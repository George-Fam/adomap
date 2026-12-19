//! Command line parsing, by hand: a few flags do not need a parser crate.
use std::ffi::OsString;

pub const USAGE: &str = "\
usage: adomap-cli snapshot [--project <name or id>] [--refresh]
       adomap-cli --help | --version

Commands:
  snapshot   Print a project's data as JSON on stdout, from the adomap desktop app's
             settings, profiles and cache. Read-only: changes no file and no server data.

Options:
  --project <name or id>   A tracked project (default: the project the app shows).
  --refresh                Fetch fresh data, as the app's Refresh does, without saving it.
  -h, --help               Show this help.
  -V, --version            Show the version.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Snapshot(SnapshotArgs),
    Help,
    Version,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SnapshotArgs {
    /// Name or id of a tracked project; `None` for the active one.
    pub project: Option<String>,
    pub refresh: bool,
}

/// Parses the arguments after the program name. `Err` is a message for stderr, shown with the
/// usage. An argument that is not valid Unicode is a usage error.
pub fn parse<I: IntoIterator<Item = OsString>>(args: I) -> Result<Command, String> {
    let args = args
        .into_iter()
        .map(|a| {
            a.into_string()
                .map_err(|_| "arguments must be valid Unicode".to_string())
        })
        .collect::<Result<Vec<String>, String>>()?;
    let mut args = args.into_iter();
    let first = args.next();
    let command = match first.as_deref() {
        None => return Err("missing command".into()),
        Some("-h" | "--help" | "help") => Command::Help,
        Some("-V" | "--version") => Command::Version,
        Some("snapshot") => Command::Snapshot(SnapshotArgs::default()),
        Some(other) => return Err(format!("unknown command '{other}'")),
    };
    if !matches!(command, Command::Snapshot(_)) {
        return match args.next() {
            None => Ok(command),
            Some(extra) => Err(format!("unexpected argument '{extra}'")),
        };
    }
    let mut out = SnapshotArgs::default();
    while let Some(arg) = args.next() {
        let value = match arg.as_str() {
            "-h" | "--help" => return Ok(Command::Help),
            "--refresh" => {
                out.refresh = true;
                continue;
            }
            // A value starting with `-` is an option forgotten after `--project` (e.g.
            // `--project --refresh`); a project name that starts with `-` takes `--project=`.
            "--project" => args
                .next()
                .filter(|v| !v.starts_with('-'))
                .ok_or_else(|| "--project needs a value".to_string())?,
            a if a.starts_with("--project=") => a["--project=".len()..].to_string(),
            other => return Err(format!("unknown option '{other}'")),
        };
        let value = value.trim();
        if value.is_empty() {
            return Err("--project needs a value".into());
        }
        if out.project.is_some() {
            return Err("--project given twice".into());
        }
        out.project = Some(value.to_string());
    }
    Ok(Command::Snapshot(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(args: &[&str]) -> Result<Command, String> {
        parse(args.iter().map(OsString::from))
    }

    #[test]
    fn parses_snapshot_flags() {
        assert_eq!(
            p(&["snapshot"]),
            Ok(Command::Snapshot(SnapshotArgs::default()))
        );
        let both = Command::Snapshot(SnapshotArgs {
            project: Some("Demo Project".into()),
            refresh: true,
        });
        assert_eq!(
            p(&["snapshot", "--project", "Demo Project", "--refresh"]),
            Ok(both.clone())
        );
        assert_eq!(
            p(&["snapshot", "--refresh", "--project=Demo Project"]),
            Ok(both)
        );
        assert_eq!(p(&["--help"]), Ok(Command::Help));
        assert_eq!(p(&["snapshot", "-h"]), Ok(Command::Help));
        assert_eq!(p(&["-V"]), Ok(Command::Version));
        assert_eq!(
            p(&["snapshot", "--project=-x"]),
            Ok(Command::Snapshot(SnapshotArgs {
                project: Some("-x".into()),
                refresh: false,
            }))
        );
    }

    #[test]
    fn rejects_bad_arguments() {
        assert!(p(&[]).is_err());
        assert!(p(&["login"]).is_err());
        assert!(p(&["snapshot", "--project"]).is_err());
        assert!(p(&["snapshot", "--project", "  "]).is_err());
        assert!(p(&["snapshot", "--project=a", "--project", "b"]).is_err());
        assert!(p(&["snapshot", "--frobnicate"]).is_err());
        assert!(p(&["snapshot", "--project", "--refresh"]).is_err());
        assert!(p(&["--help", "extra"]).is_err());
        assert!(p(&["--version", "extra"]).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            let bad = OsString::from_vec(vec![0x66, 0xff]);
            assert!(parse([OsString::from("snapshot"), OsString::from("--project"), bad]).is_err());
        }
    }
}
