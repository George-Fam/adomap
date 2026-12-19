//! Command line parsing, by hand: a few flags do not need a parser crate.

pub const USAGE: &str = "\
usage: adomap-cli snapshot [--project <name or id>] [--refresh]
       adomap-cli --help | --version

Commands:
  snapshot   Print a project's data as JSON on stdout, from the adomap desktop app's
             settings, profiles and cache. Read-only on the server.

Options:
  --project <name or id>   A tracked project (default: the project the app shows).
  --refresh                Fetch fresh data first, as the app's Refresh does, and cache it.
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
/// usage.
pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Result<Command, String> {
    let mut args = args.into_iter();
    match args.next().as_deref() {
        None => return Err("missing command".into()),
        Some("-h" | "--help" | "help") => return Ok(Command::Help),
        Some("-V" | "--version") => return Ok(Command::Version),
        Some("snapshot") => {}
        Some(other) => return Err(format!("unknown command '{other}'")),
    }
    let mut out = SnapshotArgs::default();
    while let Some(arg) = args.next() {
        let value = match arg.as_str() {
            "-h" | "--help" => return Ok(Command::Help),
            "--refresh" => {
                out.refresh = true;
                continue;
            }
            "--project" => args
                .next()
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
        parse(args.iter().map(|s| s.to_string()))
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
    }

    #[test]
    fn rejects_bad_arguments() {
        assert!(p(&[]).is_err());
        assert!(p(&["login"]).is_err());
        assert!(p(&["snapshot", "--project"]).is_err());
        assert!(p(&["snapshot", "--project", "  "]).is_err());
        assert!(p(&["snapshot", "--project=a", "--project", "b"]).is_err());
        assert!(p(&["snapshot", "--frobnicate"]).is_err());
    }
}
