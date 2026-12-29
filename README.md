<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg">
    <img alt="adomap" src="docs/images/logo-light.svg" height="72">
  </picture>
</h1>

<p align="center">
  See where your Azure DevOps project stands, what is stuck and what has to come first.
</p>

<p align="center">
  <a href="#download">Download</a> ·
  <a href="https://marketplace.visualstudio.com/items?itemName=GeorgeFam.ado-map">Marketplace</a> ·
  <a href="docs/setup.md">Setup guide</a> ·
  <a href="docs/views.md">Guide to the tabs</a> ·
  <a href="https://github.com/George-Fam/adomap/discussions">Discussions</a>
</p>

<a href="extension/images/waves.png"><img alt="Waves view of story cards linked by dependency arrows across 5 waves and 4 epic rows, with a wave limit of 5 cards" src="extension/images/waves.png" width="100%"></a>

| Roadmap | Overview | Attention | Rollup |
|:---:|:---:|:---:|:---:|
| <a href="extension/images/roadmap.png"><img alt="Roadmap view plotting features across sprints with progress bars, dependency arrows, and planning conflicts" src="extension/images/roadmap.png" width="164"></a> | <a href="extension/images/overview.png"><img alt="adomap Overview with What changed, Needs attention and five status rows" src="extension/images/overview.png" width="164"></a> | <a href="extension/images/attention.png"><img alt="Attention view listing each item once with the reasons why it needs action" src="extension/images/attention.png" width="164"></a> | <a href="extension/images/rollup.png"><img alt="Rollup view of initiatives and features with progress bars, counts, alerts, sprints, and finish dates" src="extension/images/rollup.png" width="164"></a> |

adomap reads the work items, links and sprints you already have and turns them into a roadmap, a work order and a forecast. It never changes a work item. Use it as a web extension inside Azure DevOps or as a desktop app.

## Download

| | Web extension | Desktop app |
| --- | --- | --- |
| **Best for** | The whole team | One person, several projects |
| **Where it runs** | In Azure DevOps, under **Boards** | Windows, macOS and Linux |
| **Who installs it** | An administrator, once for all projects | You |
| **Sign-in** | Browser session | Token, Microsoft Entra ID or Windows account[^signin] |
| **Only here** | Dashboard widgets | Switching between projects, command line |

Both have the same seven tabs.

| Platform | Download |
| --- | --- |
| Web extension | [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=GeorgeFam.ado-map) (Services and Server) · [.vsix file](https://github.com/George-Fam/adomap/releases/latest/download/adomap-extension.vsix) (Server without internet) |
| Windows x64 | [Installer](https://github.com/George-Fam/adomap/releases/latest/download/adomap-windows-x64-setup.exe) · [Portable .zip](https://github.com/George-Fam/adomap/releases/latest/download/adomap-windows-x64-portable.zip) |
| Windows arm64 | [Installer](https://github.com/George-Fam/adomap/releases/latest/download/adomap-windows-arm64-setup.exe) · [Portable .zip](https://github.com/George-Fam/adomap/releases/latest/download/adomap-windows-arm64-portable.zip) |
| macOS | [Universal DMG (Apple silicon and Intel)](https://github.com/George-Fam/adomap/releases/latest/download/adomap-macos-universal.dmg) |
| Linux x64 | [.AppImage](https://github.com/George-Fam/adomap/releases/latest/download/adomap-linux-x64.AppImage) · [.deb](https://github.com/George-Fam/adomap/releases/latest/download/adomap-linux-x64.deb) · [.rpm](https://github.com/George-Fam/adomap/releases/latest/download/adomap-linux-x64.rpm) |
| Linux arm64 | [.AppImage](https://github.com/George-Fam/adomap/releases/latest/download/adomap-linux-arm64.AppImage) · [.deb](https://github.com/George-Fam/adomap/releases/latest/download/adomap-linux-arm64.deb) · [.rpm](https://github.com/George-Fam/adomap/releases/latest/download/adomap-linux-arm64.rpm) |

<details>
<summary>First start and verification</summary>

- **Windows** may show "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS** asks once whether to open an app downloaded from the Internet. Choose **Open**.
- You can [verify every download](docs/setup.md#verify-a-download).

</details>

The first time, adomap detects how your project works. You check the result and save it. The [setup guide](docs/setup.md) shows each step.

## Features

### Plan the work

- Roadmap by sprint, with progress and target dates
- Up to 6 teams on one time axis
- Waves: what can start now, and what waits on what
- **Focus** on one chain of linked items
- A list of links that do not fit the plan

### Find what is stuck

- Held up, late and stale items in one list, with the reasons
- The five items to look at first
- What changed since you last selected **Mark as read**
- Ready items that are not in a sprint yet
- Snooze an item, for yourself only

### Follow progress

- Progress of each epic and feature
- Burndown, cumulative flow, velocity and critical path
- Dashboard widgets for burndown, sprint summary and held up items
- Monte Carlo forecasts from the pace of past sprints[^forecast]

<img alt="Forecast chart showing remaining story points and likely finish dates" src="docs/images/forecast.png" width="100%">

### Take it with you

- PDF report, with an option to leave out assignees
- CSV export
- JSON for scripts with [`adomap-cli`](docs/cli.md), included in the desktop app
- The same numbers for AI assistants with [`adomap-mcp`](docs/mcp.md), which needs the desktop app

### Fits your project

- Agile, Basic, CMMI, Scrum and custom processes
- Points or number of items, chosen for each team
- Whole project or one team, with search and filters
- Light, dark and Windows contrast themes

## Compatibility

Tested with Azure DevOps Services and Azure DevOps Server 25H2. Older servers may work, but are not tested.

## Privacy

No telemetry. Your project data goes only to your own server or organization. The desktop app keeps a saved sign-in in the password store of your system.

To report a security problem privately, see [SECURITY.md](SECURITY.md).

## Contributing

Questions and ideas are welcome in [Discussions](https://github.com/George-Fam/adomap/discussions), bugs in [Issues](https://github.com/George-Fam/adomap/issues). Please leave out names and texts from your project. If you want to work on the code, start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [architecture guide](docs/architecture.md).

## Thanks

adomap is built with [Tauri](https://tauri.app), [Rust](https://www.rust-lang.org), [React](https://react.dev) and [Fluent UI](https://github.com/microsoft/fluentui).

## License

[GPL-3.0-or-later](LICENSE). adomap is not made or supported by Microsoft. Azure DevOps is a trademark of Microsoft.

[^signin]: Microsoft Entra ID: Azure DevOps Services only. Windows account (Windows app): Azure DevOps Server.
[^forecast]: Needs at least 3 finished sprints with dates.
