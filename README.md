# adomap

A read-only map and planning workspace for self-hosted Azure DevOps Server projects, built to work with custom processes.

![adomap Overview showing six project status cards](docs/images/overview.png)

adomap never changes work items. The web extension saves only its own shared settings document.

## Two ways to use it

- **Desktop app**: runs on Windows, Linux, and macOS, with local caching and multi-project switching.
- **Azure Boards extension**: opens adomap as a hub inside Azure DevOps (`adomap-extension.vsix` in Releases).

For scripts and AI assistants, `adomap-cli` ([docs/cli.md](docs/cli.md)) prints project data as JSON, and `adomap-mcp` ([docs/mcp.md](docs/mcp.md)) exposes adomap's views over MCP.

## Install

| Target | How |
|---|---|
| Desktop app (Windows, Linux, macOS) | Download from the Releases page of this repository (see [docs/release.md](docs/release.md#packages) for the file list). |
| Azure Boards extension | An Azure DevOps Server administrator uploads `adomap-extension.vsix` from the Releases page under **Collection settings → Extensions**. |
| AI assistants (MCP) | Run `npx -y adomap-mcp` (see [docs/mcp.md](docs/mcp.md#setup)). |

Verify downloads and check first-launch OS warnings in [docs/setup.md](docs/setup.md#verify-a-download).

## First run

1. Open the desktop app. It shows **Connect to Azure DevOps Server** (also under **Settings**).
2. Enter **Server URL** (including any virtual directory), **Collection**, and **Project**.
3. Choose **Personal access token** and paste your token, or choose **Windows integrated (experimental)**.
4. Choose **Save**. adomap opens **Profile**.
5. Choose **Detect process** (or **Load preset**), review the levels, types, and states, and choose **Save profile**.

See [docs/setup.md](docs/setup.md) for full setup details, including internal CA certificates and troubleshooting.

## Sign in

- **Personal access token**: stored in the OS keyring only, never in a file or log. Give it **Work Items (Read)**, plus **Project and Team (Read)** for the project and team lists, and **Extension Data (Read)** if `adomap-cli` reads shared extension profiles.
- **Windows integrated (experimental)**: uses SSPI (Negotiate or NTLM) on Windows and GSSAPI (Kerberos via `kinit`) on Linux. Not supported on macOS.

## Documentation

- [Views](docs/views.md): Progress (Overview, Sprint with the Pace panel, Rollup), Plan (Roadmap, Map, Waves), Act (Attention, Blockers), and Items (Table).
- [Setup](docs/setup.md): first run, profiles, token scopes, Windows sign-in, internal CAs, and download verification.
- [adomap-cli](docs/cli.md) and [adomap-mcp](docs/mcp.md): JSON output for scripts and AI assistants.
- [Diagnose mode](docs/diagnose.md): redacted request traces for troubleshooting.
- [Architecture](docs/architecture.md) and [Releasing](docs/release.md) (for the maintainer).
- [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), and [Licence](LICENSE) (GPL-3.0-or-later).
