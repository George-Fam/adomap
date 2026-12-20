# Views

What each view in adomap shows and which question it answers.

## Toolbar and scope

Use the header at the top to switch projects (**Projects** or the project switcher when you track two or more projects) and switch between the whole project and a single team (**Scope**). The header also shows when data was last loaded (**Fetched N min ago**; hover for the exact time).

Tabs are grouped into **Progress**, **Plan**, **Act**, and **Items**. Above the view, pick **Rows** and **Cards** levels from your profile, search by title or `#id`, and filter by status, **Ready only**, or priority. In narrow windows (such as the extension inside Azure DevOps), the level and filter controls collapse into a **Filters** button with a count of active filters; search stays visible. Click any card or row to open its details panel.

adomap remembers your last view, levels, filters, chosen sprint, and **Pace** panel choices per project in local storage. A new project opens on **Overview**.

## Progress: Overview, Sprint, and Rollup

These views answer: where does the project stand, how is the sprint going, and how much is done?

- **Overview**: shows where the project stands at a glance through six cards: **Sprint pace**, **Held up**, **Late**, **Stale**, **Carried over**, and **Done so far**. Click any card to open its view (**Sprint**, **Blockers**, **Attention**, or **Rollup**).
- **Sprint**: shows how the sprint is going and what it left open, with committed, done, done late, in-progress, blocked, not-started, and removed work, plus carry-over and planned work versus recent velocity. Open the **Pace** panel inside **Sprint** for five charts: burndown, cumulative flow, velocity, Monte Carlo forecast, and critical path.
- **Rollup**: shows how far along each part of the work is, with completion bars, item and point counts, blocked and late flags, sprint spans, and rough sprint forecasts per group. Expand a group or card to inspect its children.

![Sprint view with the Pace panel burndown and cumulative flow charts](images/progress.png)

## Plan: Roadmap, Map, and Waves

These views answer: when is work planned, and in what order can it run?

- **Roadmap**: shows when each piece of work is planned, sprint by sprint, plotting each card as a bar across iterations with completion fill, target-date markers, blocked and external-dependency badges, and an unplanned column.
- **Map**: shows what is planned in which sprint and what depends on what, laying out groups as rows and iterations as columns with dependency arrows and wave badges. Use **Expanded rows** in the toolbar to choose which groups are expanded.
- **Waves**: shows what can start now and what waits on what, ordering open cards into dependency waves so everything a card depends on sits in an earlier column. You can set a per-wave limit in cards or points to see which work defers to later waves.

![Roadmap view showing story bars across sprints](images/plan.png)

## Act: Attention and Blockers

These views answer: what needs action this week, and what is stuck?

- **Attention**: runs built-in checks (such as stale items, configurable to 7, 14, or 30 days) and groups matching items by rule so you can triage them quickly.
- **Blockers**: lists what is blocked or waiting and what it holds up, showing blocked items with their reason, age, and downstream impact, followed by open external dependencies.

![Blockers view listing blocked items, age, and downstream impact](images/act.png)

## Items: Table

This view answers: how do I sort, search, and look up every card in one list?

- **Table**: shows all matching cards in a sortable table with ID, title, type, group, state, iteration, assignee, points, priority, wave, and **Waits on** (the items it depends on). Click an ID to open the item in Azure DevOps.

![Table view listing work items with status, iteration, assignee, and dependencies](images/table.png)
