![adomap banner: folded map with linked plan bars, a flying bird, and stepped blocks with a flag.](images/banner.png)

See where your Azure DevOps project stands, what is stuck and what has to come first.

adomap adds a page under **Boards** that turns your work items, links and sprints into a roadmap, a work order and a forecast.

- **Read-only for work items.** It asks only for permission to read them (`vso.work`).
- **Private.** No telemetry. Your data goes only to your own server or organization.
- **No extra sign-in.** It uses your browser session and stores no token.

The only thing it writes to Azure DevOps is its own settings.

![Waves view of story cards linked by dependency arrows across 5 waves and 4 epic rows, with a wave limit of 5 cards](images/waves.png)

![Roadmap view plotting features across sprints with progress bars, dependency arrows, and planning conflicts](images/roadmap.png)

## Plan in the right order

**Waves** puts open work in the order its links allow. You see what can start now and what waits on what. **Roadmap** shows the same work by sprint.

- Follow one chain of linked items with **Focus**
- Compare up to 6 teams on one time axis
- Find links that do not fit the plan

## Know where you stand

**Overview** answers the main questions on one page: is the sprint on pace, what is held up, what is late, and how much is done?

- The five items to look at first
- What changed since you last selected **Mark as read**
- Progress of each epic and feature in **Rollup**

![adomap Overview with What changed, Needs attention and five status rows](images/overview.png)

## Find what is stuck

**Attention** puts everything that needs action in one table. Each item is there once, with its main reason first.

- Held up, late or stale items
- Items without an estimate or a parent
- Ready items that are not in a sprint yet

![Attention view listing each item once with the reasons why it needs action](images/attention.png)

## Check progress and likely finish dates

**Sprint** has burndown, cumulative flow, velocity and critical path charts.

A Monte Carlo simulation plays through the remaining work many times with the pace of your past sprints. You get one date that is 50% likely and one that is 85% likely. It needs at least 3 finished sprints with dates.

![Forecast chart showing remaining story points and likely finish dates](images/forecast.png)

## Put it on your dashboard

Three widgets keep the sprint in view: **Sprint burndown**, **Sprint summary** and **Held up**.

![Dashboard widgets showing Sprint burndown, Sprint summary, and Held up](images/widgets.png)

## Also included

- PDF report with figures, charts, roadmap and open items (**Export report**)
- All items in one table, with **Export CSV**
- Whole project or one team, with search and filters
- Points or number of items, chosen for each team
- Light, dark and Windows contrast themes

## Get started

An administrator installs the extension once for the whole organization or collection. After that, one person sets up each project once:

1. Open **Boards**, then **adomap**.
2. Choose **Detect process**. adomap reads your types, states, fields and links, also from a custom process.
3. Check the result and select **Save profile**.

The page and the widgets are then ready for the team.

## Works with

- Azure DevOps Services
- Azure DevOps Server, tested with 25H2. Older servers may work, but are not tested. The [setup guide](https://github.com/George-Fam/adomap/blob/main/docs/setup.md) covers servers without internet access.

If you follow several projects, or cannot install extensions, use the [desktop app](https://github.com/George-Fam/adomap#download) for Windows, macOS and Linux.

## Help and source code

- [Guide to the tabs](https://github.com/George-Fam/adomap/blob/main/docs/views.md)
- [Questions and ideas](https://github.com/George-Fam/adomap/discussions)
- [Report a bug](https://github.com/George-Fam/adomap/issues) (please leave out names and texts from your project)
- [Source code](https://github.com/George-Fam/adomap)

adomap is free and open source under GPL-3.0-or-later. It is not made or supported by Microsoft. Azure DevOps is a trademark of Microsoft.
