# adomap

Read-only map and planning workspace for Azure DevOps Server projects, inside Azure Boards.

adomap adds an **adomap** hub under **Boards** for your project. It reads your work items and links using your current browser session and works with custom processes. When you open it, it shows the last loaded data at once and refreshes in the background if that data is older than 15 minutes. While open, it refreshes every 5 minutes.

![adomap Overview showing six project status cards](images/overview.png)

- **Read-only for work items**: adomap never changes work items. It saves only its own shared process profile documents in Azure DevOps extension data. Your theme and team scope choices stay in your browser.
- **Minimal permission**: requests only the `vso.work` scope (read work items).
- **Stays on your server**: all requests go to your Azure DevOps Server origin (on Azure DevOps Services, to your organization on `dev.azure.com` or `<org>.visualstudio.com`). No token is stored and no data leaves your server or organization.

## Views

Use the toolbar to switch between the whole project and a single team (**Scope**), pick your hierarchy levels (**Rows** and **Cards**), search, and filter (collapsed under **Filters** in narrow windows). Click any work item to see its details, with a link to open it in Azure DevOps.

- **Progress — Overview**: six status cards (**Sprint pace**, **Held up**, **Late**, **Stale**, **Carried over**, **Done so far**); each opens its view.
- **Progress — Sprint**: committed versus done work, carry-over, and velocity, plus the **Pace** panel with five charts (burndown, cumulative flow, velocity, Monte Carlo forecast, and critical path).
- **Progress — Rollup**: completion bars, counts, points, blocked and late flags, sprint spans, and rough forecasts per group.
- **Plan — Roadmap**: cards plotted as bars across iterations with completion fill, target dates, and badges.
- **Plan — Map**: groups as rows and iterations as columns, with dependency arrows, wave badges, and **Expanded rows**.
- **Plan — Waves**: open cards ordered into dependency waves, with optional per-wave limits in cards or points.
- **Act — Attention**: built-in checks for stale work, carry-over, missing estimates, orphans, and other issues.
- **Act — Blockers**: blocked items with age and downstream impact, plus open external dependencies.
- **Items — Table**: sortable list of all matching cards with status, iteration, assignee, points, priority, wave, and dependencies.

## Dashboard widgets

Add them from a project dashboard's widget catalog. Each shows the dashboard's team, or the team picked in its settings, and its current sprint. They read the profile saved in the hub and write nothing; until a profile is saved they ask you to set adomap up first. Data under 15 minutes old is reused, and the widgets of a dashboard share one fetch.

- **Sprint burndown** (3×2, 4×2, 4×3): the hub's burndown, with the pace against the usual sprint.
- **Sprint summary** (2×1, 3×1, 4×1): the committed work by status, in one bar.
- **Held up** (1×1, 2×1): blocked items and open external dependencies, and the one holding up the most work.

## Install on Azure DevOps Server

A collection administrator installs the extension once for each collection:

1. Download `adomap-extension.vsix` from the Releases page of the adomap repository, or get it from the Visual Studio Marketplace if it is shared with your organization.
2. In your Azure DevOps Server web portal, open **Collection Settings -> Extensions** (or **Manage extensions -> Browse local extensions**).
<!-- TODO(check): confirm exact Azure DevOps Server 25H2 navigation labels for uploading and installing a local .vsix -->
3. Upload `adomap-extension.vsix` to the local gallery, then install it into the collections that need it.
4. Open any project's **Boards** menu and choose **adomap**.
5. On first run, choose **Detect process** (or **Load preset**), review the levels, types, and states, and choose **Save profile**. The saved profile is shared with your team through extension data.

## Desktop app and source code

adomap is also available as a standalone desktop app for Windows, Linux, and macOS (with local caching, multi-project switching, `adomap-cli`, and `adomap-mcp`).

- Source code, documentation, and desktop installers: see the adomap repository (licence: GPL-3.0-or-later).
<!-- TODO(check): replace with the public GitHub repository and Releases URLs before making the Marketplace listing public -->
