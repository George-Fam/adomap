<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="adomap" src="docs/images/logo-light.svg" height="72">
  </picture>
</h1>

Read-only map and planning workspace for Azure DevOps Server and Azure DevOps Services, built for custom processes.

<a href="extension/images/waves.png"><img alt="Waves view of story cards linked by dependency arrows across 5 waves and 4 epic rows, with a wave limit of 5 cards" src="extension/images/waves.png" width="100%"></a>

| Roadmap | Overview | Attention | Rollup |
|:---:|:---:|:---:|:---:|
| <a href="extension/images/roadmap.png"><img alt="Roadmap view plotting features across sprints with progress bars, dependency arrows, and planning conflicts" src="extension/images/roadmap.png" width="164"></a> | <a href="extension/images/overview.png"><img alt="adomap Overview with What changed, Needs attention and five status rows" src="extension/images/overview.png" width="164"></a> | <a href="extension/images/attention.png"><img alt="Attention view listing each item once with the reasons why it needs action" src="extension/images/attention.png" width="164"></a> | <a href="extension/images/rollup.png"><img alt="Rollup view of initiatives and features with progress bars, counts, alerts, sprints, and finish dates" src="extension/images/rollup.png" width="164"></a> |

adomap never changes work items. The web extension saves only its own shared settings documents.

## Two ways to use it

- **Desktop app**: runs on Windows, Linux, and macOS with local caching and multi-project switching.
- **Azure Boards extension**: opens adomap as a hub and dashboard widgets inside Azure DevOps.

For scripts and AI assistants, `adomap-cli` ([docs/cli.md](docs/cli.md)) prints project data as JSON, and `adomap-mcp` ([docs/mcp.md](docs/mcp.md)) exposes adomap's views over MCP.

## Install

| Target | How |
|---|---|
| Desktop app (Windows, Linux, macOS) | Download the installer or package for your OS from the Releases page of this repository. |
| Azure Boards extension (Services) | Install from the Visual Studio Marketplace if it is shared with your organization (**Organization settings -> Extensions -> Shared**). |
| Azure Boards extension (Server) | A collection administrator uploads `adomap-extension.vsix` from Releases under **Collection settings -> Extensions**. |
| AI assistants (MCP) | Run `npx -y adomap-mcp` (see [docs/mcp.md](docs/mcp.md#setup)). |

Verify downloads and check first-launch OS warnings in [docs/setup.md](docs/setup.md#verify-a-download).

## First run (desktop app)

1. Open the desktop app. It shows **Connect to Azure DevOps** (also under **Settings**).
2. Enter **Server or organization URL** (`https://dev.azure.com/<organization>` for Services, or your Server root including any virtual directory), **Collection**, and **Project**.
3. Choose **Authentication**: **Personal access token**, **Microsoft Entra ID** (Services only), **Windows account** (Windows, Server only), or **Kerberos ticket (experimental)** (Linux, Server only).
4. Choose **Save** (or **Sign in with Microsoft** for Entra ID). adomap opens **Profile**.
5. Choose **Detect process** (or **Load preset**), review the levels, types, and states, and choose **Save profile**.

See [docs/setup.md](docs/setup.md) for sign-in options, token scopes, internal CA certificates, and web extension setup.

## Documentation

- [Views](docs/views.md): Overview, Sprint with Sprint charts, Rollup, Waves, Roadmap (with team lanes, wave badges, and dependency lines), Attention (including Held up), Table, forecasts, export, and dashboard widgets.
- [Setup](docs/setup.md): desktop and extension install, sign-in (PAT, Entra ID, Windows account, Kerberos), process profiles, internal CAs, and download verification.
- [adomap-cli](docs/cli.md) and [adomap-mcp](docs/mcp.md): JSON output and MCP tools for scripts and AI assistants.
- [Diagnose mode](docs/diagnose.md): common server issues (Public URL mismatch, throttling) and metadata-only request traces.
- [Architecture](docs/architecture.md): layers, data flow, and security boundaries.
- [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), and [Licence](LICENSE) (GPL-3.0-or-later). Each package has the licences of the npm packages, Rust crates and fonts inside it in `THIRD_PARTY_LICENSES.txt`. The app and the extension have those of Rust's standard library in `COPYRIGHT-library.html`.
