//! Command line parsing, by hand: a few flags do not need a parser crate.
use std::ffi::OsString;

pub const USAGE: &str = "\
usage: adomap-cli snapshot [--project <name or id>] [--refresh] [--team <name>]
                           [--lane-team <name>]... [--extension <publisher>.<id>]
                           [<connection> [--entra]]
       adomap-cli export --format json [the snapshot options]
       adomap-cli history --instants <t1,t2,...> [--iteration <path>] [--project <name or id>]
                          [--extension <publisher>.<id>]
       adomap-cli login [--project <name or id>] [--entra] [<connection>]
       adomap-cli logout [<connection>]
       adomap-cli --help | --version

Commands:
  snapshot   Print a project's data as JSON on stdout, from the adomap desktop app's
             settings, profiles and cache. Read-only: changes no file and no server data.
  export     --format json: the same document as snapshot (same options). CSV is not made
             here: the MCP tool export_table and the app write it.
  history    Print a project's work items as they were at past instants (the pace charts'
             history), as JSON on stdout. Past instants the app cached are read from its
             cache; the others are fetched with the app's settings and token (read-only),
             not cached.
  login      Read a personal access token from stdin, check it with one read-only
             request, and save it in the system keyring (the only thing adomap-cli writes).
             Token scopes: Work Items (Read); also Extension Data (Read) to use the
             profiles the web extension shares (always needed with --server).
             With --entra (Azure DevOps Services only): sign in with Microsoft Entra ID
             instead. adomap-cli shows a web address and a code to enter there in any
             browser, waits for the sign-in, checks it with one read-only request, and
             saves the sign-in (a refresh token) in the keyring. Without --server, the app's
             connection; the app then uses that sign-in too when set to Entra ID.
  logout     Delete the token and the Entra ID sign-in of the connection from the system
             keyring.

Options:
  --project <name or id>   A tracked project (default: the project the app shows).
  --refresh                Fetch fresh data, as the app's Refresh does, without saving it.
  --team <name>            With --refresh: that team's area paths and sprints, parents shown
                           as context; --team \"\" for the whole project. Absent: the team saved
                           in the app (with --server: the whole project).
  --lane-team <name>       With --server: another team fetched with --team, one Roadmap lane
                           each (repeat it, at most 5). Without --server: the app's saved lanes.
  --instants <t1,t2,...>   history: UTC instants, YYYY-MM-DDTHH:MM:SSZ, comma-separated (at most 60).
  --iteration <path>       history: only items in this iteration path or below it (one sprint).
                           Absent: every item of the project's query (the whole backlog).
  --entra                  login: sign in with Microsoft Entra ID (Azure DevOps Services).
                           snapshot with --server: use that sign-in instead of a token.
  --extension <pub>.<id>   The web extension whose shared profiles are read when no local
                           profile applies (default: GeorgeFam.ado-map).
  -h, --help               Show this help.
  -V, --version            Show the version.

Connection, without the desktop app (the app's settings are then not read):
  --server <url>           The server, e.g. https://tfs.example.com/tfs (Azure DevOps
                           Services: https://dev.azure.com).
  --collection <name>      The collection, e.g. DefaultCollection (Services: the organization).
  --ca-file <path>         A PEM file with the private CA of the server (logout ignores it).
  With --server, snapshot needs --project and always fetches fresh data.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Snapshot(SnapshotArgs),
    History(HistoryArgs),
    Login(LoginArgs),
    Logout(ConnectionArgs),
    Help,
    Version,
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

/// The value options a command takes.
#[derive(Default)]
struct Values {
    project: Option<String>,
    server: Option<String>,
    collection: Option<String>,
    ca_file: Option<String>,
    team: Option<String>,
    extension: Option<String>,
    instants: Option<String>,
    iteration: Option<String>,
    lane_teams: Vec<String>,
    format: Option<String>,
    refresh: bool,
    entra: bool,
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
    // Options each command takes (besides --help).
    let allowed: &[&str] = match first.as_deref() {
        None => return Err("missing command".into()),
        Some("-h" | "--help" | "help") | Some("-V" | "--version") => {
            if let Some(extra) = args.next() {
                return Err(format!("unexpected argument {}", shown(&extra)));
            }
            return Ok(if matches!(first.as_deref(), Some("-V" | "--version")) {
                Command::Version
            } else {
                Command::Help
            });
        }
        Some("snapshot") => &[
            "--project",
            "--refresh",
            "--server",
            "--collection",
            "--ca-file",
            "--team",
            "--lane-team",
            "--extension",
            "--entra",
        ],
        // `snapshot` under another name, for `--format json`.
        Some("export") => &[
            "--format",
            "--project",
            "--refresh",
            "--server",
            "--collection",
            "--ca-file",
            "--team",
            "--lane-team",
            "--extension",
            "--entra",
        ],
        // Desktop settings only: the history of a project tracked in the app.
        Some("history") => &["--project", "--instants", "--iteration", "--extension"],
        Some("login") => &[
            "--project",
            "--server",
            "--collection",
            "--ca-file",
            "--entra",
        ],
        // The same connection options as the other commands; `--ca-file` is not needed.
        Some("logout") => &["--server", "--collection", "--ca-file"],
        Some(other) => return Err(format!("unknown command {}", shown(other))),
    };
    let mut v = Values::default();
    while let Some(arg) = args.next() {
        if arg == "-h" || arg == "--help" {
            return Ok(Command::Help);
        }
        let (name, inline) = match arg.split_once('=') {
            Some((n, value)) if n.starts_with("--") => (n.to_string(), Some(value.to_string())),
            _ => (arg.clone(), None),
        };
        if !allowed.contains(&name.as_str()) {
            return Err(format!("unknown option {}", shown(&name)));
        }
        if name == "--refresh" || name == "--entra" {
            if inline.is_some() {
                return Err(format!("{name} takes no value"));
            }
            if name == "--refresh" {
                v.refresh = true;
            } else {
                v.entra = true;
            }
            continue;
        }
        // A value starting with `-` is an option forgotten after the name (e.g.
        // `--project --refresh`); a value that starts with `-` takes `--name=value`.
        let value = match inline {
            Some(value) => value,
            None => args
                .next()
                .filter(|v| !v.starts_with('-'))
                .ok_or_else(|| format!("{name} needs a value"))?,
        };
        let value = value.trim();
        // Repeatable.
        if name == "--lane-team" {
            if value.is_empty() {
                return Err("--lane-team needs a value".into());
            }
            v.lane_teams.push(value.to_string());
            continue;
        }
        // `--team ""` is the whole project.
        if value.is_empty() && name != "--team" {
            return Err(format!("{name} needs a value"));
        }
        let slot = match name.as_str() {
            "--project" => &mut v.project,
            "--server" => &mut v.server,
            "--collection" => &mut v.collection,
            "--team" => &mut v.team,
            "--format" => &mut v.format,
            "--extension" => &mut v.extension,
            "--instants" => &mut v.instants,
            "--iteration" => &mut v.iteration,
            _ => &mut v.ca_file,
        };
        if slot.is_some() {
            return Err(format!("{name} given twice"));
        }
        *slot = Some(value.to_string());
    }
    let connection = match (v.server, v.collection) {
        (Some(server_url), Some(collection)) => ConnectionArgs {
            server: Some(CliConnection {
                server_url,
                collection,
                ca_file: v.ca_file.unwrap_or_default(),
            }),
        },
        (None, None) if v.ca_file.is_none() => ConnectionArgs::default(),
        (Some(_), None) => return Err("--server needs --collection".into()),
        _ => return Err("--collection and --ca-file need --server".into()),
    };
    Ok(match first.as_deref() {
        Some("snapshot" | "export") => {
            let command = first.as_deref().unwrap_or("snapshot");
            if command == "export" {
                match v.format.as_deref() {
                    Some("json") => {}
                    Some("csv") => {
                        return Err("export makes JSON only (--format json); CSV comes from the app's export and the MCP tool export_table".into())
                    }
                    Some(_) => return Err("--format must be json".into()),
                    None => return Err("export needs --format json".into()),
                }
            }
            if connection.server.is_some() && v.project.is_none() {
                return Err(format!("with --server, {command} needs --project"));
            }
            if connection.server.is_none() && v.entra {
                return Err(
                    "--entra needs --server (the app's settings say how it signs in)".into(),
                );
            }
            if connection.server.is_none() && !v.lane_teams.is_empty() {
                return Err(
                    "--lane-team needs --server (without it, the lanes saved in the app are used)"
                        .into(),
                );
            }
            if connection.server.is_none() && v.team.is_some() && !v.refresh {
                return Err(
                    "--team needs --refresh (the app's cached data is of its saved team)".into(),
                );
            }
            Command::Snapshot(SnapshotArgs {
                project: v.project,
                refresh: v.refresh,
                connection,
                entra: v.entra,
                team: v.team,
                lane_teams: v.lane_teams,
                extension: v.extension,
            })
        }
        Some("history") => {
            let instants: Vec<String> = v
                .instants
                .ok_or("history needs --instants")?
                .split(',')
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect();
            if instants.is_empty() {
                return Err("--instants needs a value".into());
            }
            Command::History(HistoryArgs {
                project: v.project,
                instants,
                iteration: v.iteration,
                extension: v.extension,
            })
        }
        Some("login") => Command::Login(LoginArgs {
            project: v.project,
            connection,
            entra: v.entra,
        }),
        _ => Command::Logout(connection),
    })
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
        assert_eq!(p(&["--help"]), Ok(Command::Help));
        assert_eq!(p(&["snapshot", "-h"]), Ok(Command::Help));
        assert_eq!(p(&["-V"]), Ok(Command::Version));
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
        assert!(p(&["--help", "extra"]).is_err());
        assert!(p(&["--version", "extra"]).is_err());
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
            vec!["--help", pat.as_str()],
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
