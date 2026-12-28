![adomap banner: folded map with linked plan bars, a flying bird, and stepped blocks with a flag.](images/banner.png)

Read-only map and planning workspace for Azure DevOps Server and Azure DevOps Services, inside Azure Boards.

- **Read-only for work items**: adomap never changes work items. It saves only its own shared process profile documents in Azure DevOps extension data. Your theme, team scope, lane choices, and the copy used for **What changed** stay in your browser.
- **Minimal permission**: requests only the `vso.work` scope (read work items).
- **Stays on your server or organization**: on Azure DevOps Server, all requests go to your server origin. On Azure DevOps Services, all requests go to your organization (`dev.azure.com` or `<org>.visualstudio.com`). No token is stored and no data leaves your server or organization.

![Waves view of story cards linked by dependency arrows across 5 waves and 4 epic rows, with a wave limit of 5 cards](images/waves.png)

![Roadmap view plotting features across sprints with progress bars, dependency arrows, and planning conflicts](images/roadmap.png)

adomap adds an **adomap** hub under **Boards** for your project. It reads your work items and links using your current browser session and works with custom processes. When you open it, it shows the last loaded data at once and refreshes in the background if that data is older than 15 minutes. While open, it refreshes every 5 minutes.

## Views

Use the toolbar to switch between **Whole project** and a single team (**Scope**), add extra teams as Roadmap lanes (**Lanes**, on Roadmap only), pick your hierarchy levels (**Rows** and **Cards**), search, and filter (collapsed under **Filters** in narrow windows). Click any work item to open its details panel, with a link to open it in Azure DevOps and an on-demand **Forecast** for epics and features.

- **Overview**: what changed since you last selected **Mark as read**, the five items that most need attention, and five status rows (**Sprint pace**, **Held up**, **Late**, **Stale**, **Done so far**); each opens its view.
- **Sprint**: committed versus done work, carry-over, and velocity, plus the **Sprint charts** panel with five charts (burndown, cumulative flow, stacked **All teams** and **By team** velocity in whole-project scope, Monte Carlo forecast, and critical path).
- **Rollup**: table with completion bars, counts, points, blocked and late flags, sprint spans, a **Finish** column, and on-demand forecasts per group.
- **Waves**: open cards ordered into dependency waves, with optional per-wave limits in cards or points.
- **Roadmap**: cards grouped by parent and plotted as bars across sprints, with completion fill, target dates, wave badges, on-demand dependency arrows with **All arrows** and planning conflict flags and list, and stacked team lanes (up to 5 extra teams, 6 teams total) on a shared date axis.
- **Attention**: one sortable table (one row per item with all its reasons) with filters for **Held up** (blocked items with age and downstream impact, plus open external dependencies), **Late**, **Stale**, **Missing estimate**, **Orphans** and more, **What's next**, **Nearly done**, and **Snoozed**. You can snooze items locally in your browser.
- **Table**: sortable list of all matching cards with status, iteration, assignee, points, priority, wave, dependencies, and **Export CSV** / **Copy**.
- **Report**: **Export report** saves a PDF with the figures, charts, roadmap and open cards, with or without the names of people.

![adomap Overview with What changed, Needs attention and five status rows](images/overview.png)

![Attention view listing each item once with the reasons why it needs action](images/attention.png)

### Forecasts

Open any epic or feature in the detail panel and choose **Forecast -> Show forecast** (or click **Forecast** on a Rollup row) to see likely completion dates from past sprints' pace. In **Whole project** scope, each team runs at its own pace and outcomes are calendar dates.

![Forecast chart showing remaining story points and likely finish dates](images/forecast.png)

## Dashboard widgets

Add widgets from a project dashboard's widget catalog. Each shows the dashboard's team (or the team picked in its settings) and its current sprint. They read the profile saved in the hub and write nothing. Until a profile is saved, they ask you to set adomap up first. The footer says **default profile** when the project has no profile of its own. Data under 15 minutes old is reused, and the widgets on a dashboard share one fetch. When a sprint has no history yet, the burndown shows "No history for this sprint yet."

![Dashboard widgets showing Sprint burndown, Sprint summary, and Held up](images/widgets.png)

- **Sprint burndown** (3×2, 4×2, 4×3): the hub's burndown, with pace against the usual sprint. **Unit** offers **Automatic** (default), **Points**, and **Count**. Automatic follows the team unit in adomap. Saved widgets keep **Points** or **Count** when you explicitly chose it in the widget settings. A widget saved without changing **Unit** follows the team. The unit and its reason appear beside the sprint name.
- **Sprint summary** (2×1, 3×1, 4×1): committed work by status in one bar.
- **Held up** (1×1, 2×1): blocked items and open external dependencies, and the one holding up the most work.

## Install on Azure DevOps Services

Install the extension from the Visual Studio Marketplace if it is shared with your organization:

1. Open **Organization settings -> Extensions -> Shared**.
2. Select **adomap** and choose **Install**.
3. Open any project's **Boards** menu and choose **adomap**.
4. On first run, choose **Detect process** (or **Load preset**), review the levels, types, and states, and choose **Save profile**. The saved profile is shared with your team through extension data.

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
