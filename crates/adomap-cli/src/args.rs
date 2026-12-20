//! Command line parsing with clap (derive). Errors are worded here, not by clap: an argument
//! is repeated only if it is short and plain, as it may be a token pasted in the wrong place.
use std::ffi::OsString;

use clap::error::{ContextKind, ContextValue, ErrorKind};
use clap::{Args, CommandFactory, Parser, Subcommand};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Snapshot(SnapshotArgs),
    History(HistoryArgs),
    Login(LoginArgs),
    Logout(ConnectionArgs),
    /// The help text to print on stdout.
    Help(String),
    /// The version line to print on stdout.
    Version(String),
}

/// A connection given on the command line. `None` when `--server` is not given: the desktop
/// app's settings are used.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConnectionArgs {
    pub server: Option<CliConnection>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CliConnection {
    pub server_url: String,
    pub collection: String,
    /// Empty for none.
    pub ca_file: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SnapshotArgs {
    /// Name or id of a tracked project; `None` for the active one.
    pub project: Option<String>,
    pub refresh: bool,
    pub connection: ConnectionArgs,
    /// `--entra`: with `--server`, use the connection's Entra ID sign-in.
    pub entra: bool,
    /// The team for this run: `Some("")` for the whole project, `None` for the saved scope
    /// (with `--server`: the whole project).
    pub team: Option<String>,
    /// `--lane-team`, in the order given (with `--server` only): more teams, one lane each.
    pub lane_teams: Vec<String>,
    /// `publisher.id` of the web extension, `None` for the published one.
    pub extension: Option<String>,
}

/// `history`: the app's history request (`HistoryRequest`) for a tracked project.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryArgs {
    /// Name or id of a tracked project; `None` for the active one.
    pub project: Option<String>,
    /// The instants as given, in order; checked by the service (`history::plan`).
    pub instants: Vec<String>,
    /// Iteration path; `None` for the whole backlog.
    pub iteration: Option<String>,
    /// `publisher.id` of the web extension, `None` for the published one.
    pub extension: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoginArgs {
    /// Project the token is checked on; `None`: the app's active project, else the collection.
    pub project: Option<String>,
    pub connection: ConnectionArgs,
    /// `--entra`: sign in with Entra ID (device code flow) instead of reading a token.
    pub entra: bool,
}

/// Print the adomap desktop app's data as JSON, for scripts and the MCP package.
#[derive(Parser)]
#[command(
    name = "adomap-cli",
    version,
    after_help = "Connection options (--server, --collection, --ca-file): without the desktop \
                  app, whose settings are then not read. With --server, snapshot needs \
                  --project and always fetches fresh data."
)]
struct Cli {
    #[command(subcommand)]
    command: Sub,
}

#[derive(Subcommand)]
enum Sub {
    /// Print a project's data as JSON (read-only)
    ///
    /// Print a project's data as JSON on stdout, from the adomap desktop app's settings,
    /// profiles and cache. Read-only: changes no file and no server data.
    Snapshot(SnapshotOpts),
    /// The same document as snapshot, with --format json
    ///
    /// --format json: the same document as snapshot (same options). CSV is not made here: the
    /// MCP tool export_table and the app write it.
    Export(ExportOpts),
    /// Print work items as they were at past instants
    ///
    /// Print a project's work items as they were at past instants (the pace charts' history),
    /// as JSON on stdout. Past instants the app cached are read from its cache; the others are
    /// fetched with the app's settings and token (read-only), not cached.
    History(HistoryOpts),
    /// Save a token (read from stdin) or an Entra ID sign-in in the keyring
    ///
    /// Read a personal access token from stdin, check it with one read-only request, and save
    /// it in the system keyring (the only thing adomap-cli writes). Token scopes: Work Items
    /// (Read); also Extension Data (Read) to use the profiles the web extension shares (always
    /// needed with --server).
    ///
    /// With --entra (Azure DevOps Services only): sign in with Microsoft Entra ID instead.
    /// adomap-cli shows a web address and a code to enter there in any browser, waits for the
    /// sign-in, checks it with one read-only request, and saves the sign-in (a refresh token)
    /// in the keyring. Without --server, the app's connection; the app then uses that sign-in
    /// too when set to Entra ID.
    Login(LoginOpts),
    /// Delete the connection's token and Entra ID sign-in from the keyring
    Logout(ConnectionOpts),
}

/// Connection, without the desktop app (the app's settings are then not read).
#[derive(Args)]
#[command(next_help_heading = "Connection, without the desktop app")]
struct ConnectionOpts {
    /// The server, e.g. https://tfs.example.com/tfs (Azure DevOps Services:
    /// https://dev.azure.com).
    #[arg(long, value_name = "url", value_parser = value)]
    server: Option<String>,
    /// The collection, e.g. DefaultCollection (Services: the organization).
    #[arg(long, value_name = "name", value_parser = value)]
    collection: Option<String>,
    /// A PEM file with the private CA of the server (logout ignores it).
    #[arg(long = "ca-file", value_name = "path", value_parser = value)]
    ca_file: Option<String>,
}

#[derive(Args)]
struct SnapshotOpts {
    /// A tracked project (default: the project the app shows).
    #[arg(long, value_name = "name or id", value_parser = value)]
    project: Option<String>,
    /// Fetch fresh data, as the app's Refresh does, without saving it.
    #[arg(long)]
    refresh: bool,
    /// With --refresh: that team's area paths and sprints, parents shown as context; --team ""
    /// for the whole project. Absent: the team saved in the app (with --server: the whole
    /// project).
    #[arg(long, value_name = "name", value_parser = team)]
    team: Option<String>,
    /// With --server: another team fetched with --team, one Roadmap lane each (repeat it, at
    /// most 5). Without --server: the app's saved lanes.
    #[arg(long = "lane-team", value_name = "name", value_parser = value)]
    lane_teams: Vec<String>,
    /// The web extension whose shared profiles are read when no local profile applies
    /// (default: GeorgeFam.ado-map).
    #[arg(long, value_name = "publisher.id", value_parser = value)]
    extension: Option<String>,
    /// With --server: use the connection's Entra ID sign-in instead of a token.
    #[arg(long)]
    entra: bool,
    #[command(flatten)]
    connection: ConnectionOpts,
}

#[derive(Args)]
struct ExportOpts {
    /// The output format: json (the only one).
    #[arg(long, value_name = "json", value_parser = value)]
    format: Option<String>,
    #[command(flatten)]
    snapshot: SnapshotOpts,
}

#[derive(Args)]
struct HistoryOpts {
    /// UTC instants, YYYY-MM-DDTHH:MM:SSZ, comma-separated (at most 60).
    #[arg(long, value_name = "t1,t2,...", value_parser = value)]
    instants: String,
    /// Only items in this iteration path or below it (one sprint). Absent: every item of the
    /// project's query (the whole backlog).
    #[arg(long, value_name = "path", value_parser = value)]
    iteration: Option<String>,
    /// A tracked project (default: the project the app shows).
    #[arg(long, value_name = "name or id", value_parser = value)]
    project: Option<String>,
    /// The web extension whose shared profiles are read when no local profile applies
    /// (default: GeorgeFam.ado-map).
    #[arg(long, value_name = "publisher.id", value_parser = value)]
    extension: Option<String>,
}

#[derive(Args)]
struct LoginOpts {
    /// The project the token is checked on (default: the project the app shows).
    #[arg(long, value_name = "name or id", value_parser = value)]
    project: Option<String>,
    /// Sign in with Microsoft Entra ID (Azure DevOps Services) instead of reading a token.
    #[arg(long)]
    entra: bool,
    #[command(flatten)]
    connection: ConnectionOpts,
}

/// A value, trimmed; empty is refused.
fn value(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Err("needs a value".into())
    } else {
        Ok(trimmed.to_string())
    }
}

/// `--team`, trimmed: `""` is the whole project.
fn team(raw: &str) -> Result<String, String> {
    Ok(raw.trim().to_string())
}

/// An argument for an error message: quoted if it is short and plain (an option name, a
/// command), else not shown, as it may be a token pasted in the wrong place.
fn shown(arg: &str) -> String {
    if arg.len() <= 24 && arg.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        format!("'{arg}'")
    } else {
        "(not shown)".to_string()
    }
}

/// A string from a clap error's context.
fn context(err: &clap::Error, kind: ContextKind) -> Option<String> {
    match err.get(kind)? {
        ContextValue::String(s) => Some(s.clone()),
        ContextValue::Strings(s) => Some(s.join(", ")),
        _ => None,
    }
}

/// An option of ours as clap names it (`--project <name or id>`), without its value name.
fn option_name(arg: &str) -> &str {
    arg.split_whitespace().next().unwrap_or(arg)
}

/// The message for a clap error. What the user typed is shown only through `shown`; option
/// names and the usage come from the definitions above.
fn message(err: &clap::Error) -> String {
    let arg = context(err, ContextKind::InvalidArg).unwrap_or_default();
    match err.kind() {
        ErrorKind::InvalidSubcommand => {
            let typed = context(err, ContextKind::InvalidSubcommand).unwrap_or_default();
            format!("unknown command {}", shown(&typed))
        }
        ErrorKind::UnknownArgument => {
            let name = arg.split_once('=').map_or(arg.as_str(), |(n, _)| n);
            if name.starts_with('-') {
                format!("unknown option {}", shown(name))
            } else {
                format!("unexpected argument {}", shown(name))
            }
        }
        ErrorKind::InvalidValue
        | ErrorKind::ValueValidation
        | ErrorKind::NoEquals
        | ErrorKind::WrongNumberOfValues => format!("{} needs a value", option_name(&arg)),
        ErrorKind::TooManyValues => format!("{} takes no value", option_name(&arg)),
        ErrorKind::ArgumentConflict => {
            let prior = context(err, ContextKind::PriorArg).unwrap_or_default();
            if prior.is_empty() || prior == arg {
                format!("{} given twice", option_name(&arg))
            } else {
                format!(
                    "{} cannot be used with {}",
                    option_name(&arg),
                    option_name(&prior)
                )
            }
        }
        ErrorKind::MissingRequiredArgument => format!("missing {arg}"),
        ErrorKind::MissingSubcommand | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand => {
            "missing command".into()
        }
        ErrorKind::InvalidUtf8 => "arguments must be valid Unicode".into(),
        other => other.as_str().unwrap_or("invalid arguments").to_string(),
    }
}

/// A usage error: the message, then the usage of `command` (the program's without one).
fn usage_error(message: &str, command: Option<&str>) -> String {
    let mut cli = Cli::command();
    cli.build();
    let usage = match command.and_then(|name| cli.find_subcommand_mut(name)) {
        Some(sub) => sub.render_usage(),
        None => cli.render_usage(),
    };
    format!("{message}\n\n{usage}\n\nFor more information, try '--help'.")
}

fn connection(opts: ConnectionOpts) -> Result<ConnectionArgs, String> {
    Ok(match (opts.server, opts.collection) {
        (Some(server_url), Some(collection)) => ConnectionArgs {
            server: Some(CliConnection {
                server_url,
                collection,
                ca_file: opts.ca_file.unwrap_or_default(),
            }),
        },
        (None, None) if opts.ca_file.is_none() => ConnectionArgs::default(),
        (Some(_), None) => return Err("--server needs --collection".into()),
        _ => return Err("--collection and --ca-file need --server".into()),
    })
}

fn snapshot(command: &str, opts: SnapshotOpts) -> Result<Command, String> {
    let connection = connection(opts.connection)?;
    if connection.server.is_some() && opts.project.is_none() {
        return Err(format!("with --server, {command} needs --project"));
    }
    if connection.server.is_none() && opts.entra {
        return Err("--entra needs --server (the app's settings say how it signs in)".into());
    }
    if connection.server.is_none() && !opts.lane_teams.is_empty() {
        return Err(
            "--lane-team needs --server (without it, the lanes saved in the app are used)".into(),
        );
    }
    if connection.server.is_none() && opts.team.is_some() && !opts.refresh {
        return Err("--team needs --refresh (the app's cached data is of its saved team)".into());
    }
    Ok(Command::Snapshot(SnapshotArgs {
        project: opts.project,
        refresh: opts.refresh,
        connection,
        entra: opts.entra,
        team: opts.team,
        lane_teams: opts.lane_teams,
        extension: opts.extension,
    }))
}

/// Parses the arguments after the program name. `Err` is a usage error for stderr (exit code
/// 2). An argument that is not valid Unicode is a usage error.
pub fn parse<I: IntoIterator<Item = OsString>>(args: I) -> Result<Command, String> {
    let args: Vec<OsString> = args.into_iter().collect();
    // The command, for the usage shown with an error (`None` if it is not one of ours).
    let command = args
        .first()
        .and_then(|a| a.to_str())
        .filter(|a| Cli::command().find_subcommand(a).is_some())
        .map(str::to_string);
    let argv = std::iter::once(OsString::from("adomap-cli")).chain(args);
    parse_cli(argv).map_err(|message| usage_error(&message, command.as_deref()))
}

fn parse_cli(argv: impl Iterator<Item = OsString>) -> Result<Command, String> {
    let cli = match Cli::try_parse_from(argv) {
        Ok(cli) => cli,
        Err(err) => {
            return match err.kind() {
                ErrorKind::DisplayHelp => Ok(Command::Help(err.render().to_string())),
                ErrorKind::DisplayVersion => Ok(Command::Version(err.render().to_string())),
                _ => Err(message(&err)),
            }
        }
    };
    match cli.command {
        Sub::Snapshot(opts) => snapshot("snapshot", opts),
        Sub::Export(opts) => {
            match opts.format.as_deref() {
                Some("json") => {}
                Some("csv") => {
                    return Err("export makes JSON only (--format json); CSV comes from the app's export and the MCP tool export_table".into())
                }
                Some(_) => return Err("--format must be json".into()),
                None => return Err("export needs --format json".into()),
            }
            snapshot("export", opts.snapshot)
        }
        Sub::History(opts) => {
            let instants: Vec<String> = opts
                .instants
                .split(',')
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect();
            if instants.is_empty() {
                return Err("--instants needs a value".into());
            }
            Ok(Command::History(HistoryArgs {
                project: opts.project,
                instants,
                iteration: opts.iteration,
                extension: opts.extension,
            }))
        }
        Sub::Login(opts) => Ok(Command::Login(LoginArgs {
            project: opts.project,
            connection: connection(opts.connection)?,
            entra: opts.entra,
        })),
        Sub::Logout(opts) => Ok(Command::Logout(connection(opts)?)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(args: &[&str]) -> Result<Command, String> {
        parse(args.iter().map(OsString::from))
    }

    fn cli(server: &str, collection: &str, ca: &str) -> ConnectionArgs {
        ConnectionArgs {
            server: Some(CliConnection {
                server_url: server.into(),
                collection: collection.into(),
                ca_file: ca.into(),
            }),
        }
    }

    #[test]
    fn export_is_snapshot_in_json() {
        assert_eq!(
            p(&[
                "export",
                "--format",
                "json",
                "--project",
                "Demo",
                "--refresh"
            ]),
            p(&["snapshot", "--project", "Demo", "--refresh"])
        );
        assert!(p(&["export"]).is_err());
        assert!(p(&["export", "--format", "csv", "--view", "table"]).is_err());
        assert!(p(&["export", "--format", "csv"])
            .unwrap_err()
            .contains("export_table"));
        assert!(p(&["export", "--format", "xml"]).is_err());
        assert!(p(&["snapshot", "--format", "json"]).is_err());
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
            connection: ConnectionArgs::default(),
            team: None,
            entra: false,
            lane_teams: Vec::new(),
            extension: None,
        });
        assert_eq!(
            p(&["snapshot", "--project", "Demo Project", "--refresh"]),
            Ok(both.clone())
        );
        assert_eq!(
            p(&["snapshot", "--refresh", "--project=Demo Project"]),
            Ok(both)
        );
        assert!(matches!(p(&["--help"]), Ok(Command::Help(h)) if h.contains("snapshot")));
        assert!(matches!(p(&["help"]), Ok(Command::Help(_))));
        assert!(matches!(p(&["snapshot", "-h"]), Ok(Command::Help(h)) if h.contains("--refresh")));
        assert_eq!(
            p(&["-V"]),
            Ok(Command::Version(format!(
                "adomap-cli {}\n",
                env!("CARGO_PKG_VERSION")
            )))
        );
        assert_eq!(
            p(&["snapshot", "--project=-x"]),
            Ok(Command::Snapshot(SnapshotArgs {
                project: Some("-x".into()),
                ..SnapshotArgs::default()
            }))
        );
        assert_eq!(
            p(&[
                "snapshot",
                "--server",
                "https://tfs.example.com/tfs",
                "--collection=Default Collection",
                "--ca-file",
                "/tmp/ca.pem",
                "--project",
                "Atlas",
                "--team=Atlas Team",
                "--lane-team",
                "Atlas Data",
                "--lane-team=Atlas Platform",
                "--extension",
                "Test.ado-map"
            ]),
            Ok(Command::Snapshot(SnapshotArgs {
                project: Some("Atlas".into()),
                refresh: false,
                team: Some("Atlas Team".into()),
                entra: false,
                lane_teams: vec!["Atlas Data".into(), "Atlas Platform".into()],
                extension: Some("Test.ado-map".into()),
                connection: cli(
                    "https://tfs.example.com/tfs",
                    "Default Collection",
                    "/tmp/ca.pem"
                ),
            }))
        );
    }

    #[test]
    fn parses_history() {
        assert_eq!(
            p(&[
                "history",
                "--instants",
                "2026-01-05T00:00:00Z, 2026-01-06T00:00:00Z",
                "--iteration=Atlas\\Sprint 1",
                "--project=-x"
            ]),
            Ok(Command::History(HistoryArgs {
                project: Some("-x".into()),
                instants: vec!["2026-01-05T00:00:00Z".into(), "2026-01-06T00:00:00Z".into()],
                iteration: Some("Atlas\\Sprint 1".into()),
                extension: None,
            }))
        );
        assert!(p(&["history"]).is_err());
        assert!(p(&["history", "--instants", ","]).is_err());
        assert!(p(&["history", "--instants=2026-01-05T00:00:00Z", "--iteration="]).is_err());
        assert!(p(&["history", "--instants=2026-01-05T00:00:00Z", "--refresh"]).is_err());
        assert!(p(&[
            "history",
            "--instants=2026-01-05T00:00:00Z",
            "--server",
            "https://x.example.com",
            "--collection",
            "C"
        ])
        .is_err());
    }

    #[test]
    fn parses_login_and_logout() {
        assert_eq!(p(&["login"]), Ok(Command::Login(LoginArgs::default())));
        assert_eq!(
            p(&[
                "login",
                "--server=https://tfs.example.com",
                "--collection",
                "C",
                "--project",
                "Atlas"
            ]),
            Ok(Command::Login(LoginArgs {
                project: Some("Atlas".into()),
                connection: cli("https://tfs.example.com", "C", ""),
                entra: false,
            }))
        );
        assert_eq!(
            p(&[
                "login",
                "--entra",
                "--server",
                "https://dev.azure.com",
                "--collection",
                "example-org"
            ]),
            Ok(Command::Login(LoginArgs {
                project: None,
                connection: cli("https://dev.azure.com", "example-org", ""),
                entra: true,
            }))
        );
        assert_eq!(
            p(&["login", "--entra"]),
            Ok(Command::Login(LoginArgs {
                entra: true,
                ..LoginArgs::default()
            }))
        );
        assert!(p(&["login", "--entra=yes"]).is_err());
        assert!(p(&["logout", "--entra"]).is_err());
        assert!(p(&["history", "--instants=2026-01-05T00:00:00Z", "--entra"]).is_err());
        assert!(p(&["snapshot", "--entra"]).is_err());
        assert_eq!(
            p(&["logout"]),
            Ok(Command::Logout(ConnectionArgs::default()))
        );
        assert_eq!(
            p(&[
                "logout",
                "--server",
                "https://tfs.example.com",
                "--collection",
                "C"
            ]),
            Ok(Command::Logout(cli("https://tfs.example.com", "C", "")))
        );
    }

    #[test]
    fn rejects_bad_arguments() {
        assert!(p(&[]).is_err());
        assert!(p(&["frobnicate"]).is_err());
        assert!(p(&["snapshot", "--project"]).is_err());
        assert!(p(&["snapshot", "--project", "  "]).is_err());
        assert!(p(&["snapshot", "--project=a", "--project", "b"]).is_err());
        assert!(p(&["snapshot", "--frobnicate"]).is_err());
        assert!(p(&["snapshot", "--project", "--refresh"]).is_err());
        assert!(p(&["snapshot", "--refresh=yes"]).is_err());
        // A connection needs both server and collection; snapshot with one needs a project.
        assert!(p(&[
            "snapshot",
            "--server",
            "https://x.example.com",
            "--project",
            "A"
        ])
        .is_err());
        assert!(p(&["login", "--collection", "C"]).is_err());
        assert!(p(&["login", "--ca-file", "/tmp/ca.pem"]).is_err());
        assert!(p(&[
            "snapshot",
            "--server",
            "https://x.example.com",
            "--collection",
            "C"
        ])
        .is_err());
        // Options a command does not take. No token on the command line, ever.
        assert!(p(&["login", "--refresh"]).is_err());
        assert!(p(&["login", "--token", "x"]).is_err());
        assert!(p(&["login", "--pat=x"]).is_err());
        assert!(p(&["logout", "--project", "A"]).is_err());
        assert!(p(&["logout", "--ca-file", "/tmp/ca.pem"]).is_err());
        assert!(p(&[
            "logout",
            "--server",
            "https://x.example.com",
            "--collection",
            "C",
            "--ca-file",
            "/tmp/ca.pem"
        ])
        .is_ok());
        // The app's cache is of its saved team: another team needs a refresh. `""` is the
        // whole project.
        assert!(p(&["snapshot", "--team", "T"]).is_err());
        for (arg, team) in [("--team=T", "T"), ("--team=", ""), ("--team= ", "")] {
            assert_eq!(
                p(&["snapshot", "--refresh", arg]),
                Ok(Command::Snapshot(SnapshotArgs {
                    refresh: true,
                    team: Some(team.into()),
                    ..SnapshotArgs::default()
                })),
                "{arg}"
            );
        }
        assert!(p(&["snapshot", "--refresh", "--team", ""]).is_ok());
        // Lanes on the command line need --server; the app's saved lanes apply otherwise.
        assert!(p(&["snapshot", "--refresh", "--lane-team", "T"]).is_err());
        assert!(p(&["history", "--instants", "x", "--lane-team", "T"]).is_err());
        assert!(p(&["snapshot", "--refresh", "--project="]).is_err());
        assert!(p(&["login", "--team", "T"]).is_err());
        assert!(p(&["login", "--extension", "a.b"]).is_err());
        // A token pasted in the wrong place is not repeated.
        let pat = "a".repeat(52);
        for args in [
            vec!["login", pat.as_str()],
            vec!["login", "--token", pat.as_str()],
            vec![pat.as_str()],
            vec!["help", pat.as_str()],
            vec!["snapshot", "--refresh", pat.as_str()],
            vec!["snapshot", &format!("--refresh={pat}")],
            vec!["snapshot", "--project", "A", "--project", pat.as_str()],
        ] {
            assert!(!p(&args).unwrap_err().contains(&pat), "{args:?}");
        }
        assert!(!p(&["login", "--token=secret"])
            .unwrap_err()
            .contains("secret"));
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            let bad = OsString::from_vec(vec![0x66, 0xff]);
            assert!(parse([OsString::from("snapshot"), OsString::from("--project"), bad]).is_err());
        }
    }
}
