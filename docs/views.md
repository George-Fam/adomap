# Views

What each view in adomap shows and which question it answers.

## Toolbar and scope

Use the header at the top to switch projects (**Projects** or the project switcher when you track two or more projects) and switch between **Whole project** and a single team (**Scope**). Next to **Scope**, use **Lanes** to add extra teams to the Roadmap. The header also shows when data was last loaded (**Fetched N min ago**; hover for the exact time).

Tabs are grouped into **Progress**, **Plan**, **Act**, and **Items**. Above the view, pick **Rows** and **Cards** levels from your profile, search by title or `#id`, and filter by status, **Ready only**, or priority. In narrow windows (such as the extension inside Azure DevOps), the level and filter controls collapse into a **Filters** button with a count of active filters; search stays visible. Click any card or row to open its details panel.

adomap remembers your last view, levels, filters, chosen sprint, folded groups, and **Pace** panel choices per project in local storage. A new project opens on **Overview**.

The former **Map** and **Blockers** tabs are gone in both the desktop app and the web extension. **Roadmap** has everything planned by sprint (groups, wave badges, dependency arrows, and planning conflicts). **Attention**'s **Held up** filter has the two lists from **Blockers**. If your last view was **Map**, you start in **Roadmap**. If it was **Blockers**, you start in **Attention** with **Held up** selected. adomap keeps the filters, levels, and folded groups you chose.

## Progress: Overview, Sprint, and Rollup

These views answer: where does the project stand, how is the sprint going, and how much is done?

- **Overview**: shows where the project stands at a glance through five cards: **Sprint pace**, **Held up**, **Late**, **Stale**, and **Done so far**. Click any card to open its view (**Sprint**, **Attention**, or **Rollup**). When **Scope** is one team and other teams are loaded with **Lanes**, a note above the cards names that team.
- **Sprint**: shows how the sprint is going and what it left open, with committed, done, done late, in-progress, blocked, not-started, and removed work, plus carry-over and planned work versus recent velocity. Open the **Pace** panel inside **Sprint** for five charts: burndown, cumulative flow, velocity, Monte Carlo forecast, and critical path.
  - In **Whole project** scope, **Velocity** shows an **All teams** chart first on the default team's sprints, with bars stacked by team in the same colours as the Roadmap team lanes. Per-team charts sit under a collapsed **By team** section.
  - The burndown defaults to **Points** and can switch to **Count** (remaining work items, where unestimated items count as 1), updating its overlays, table, and day list without extra server requests. When the profile has no points field, or points are only on a level above the cards, the burndown shows **Count** automatically while the other Pace charts still need points. When no items in a sprint have points, the burndown in **Points** shows a note pointing to **Count** instead of an empty chart. Cumulative flow and velocity measure story points only, so they show a note instead of an empty chart when no items in the sprint (cumulative flow) or in the sprints shown (velocity) have points.
  - History fetches are cached per scope so repeat opens are faster. For a sprint with mid-sprint imports, the burndown draws from the first day with data and shows a "No history before" note.
- **Rollup**: shows how far along each part of the work is, with completion bars, item and point counts, blocked and late flags, sprint spans, a simple-average estimate per group, and an on-demand **Forecast** button (see [Forecasts](#forecasts)). Expand a group or card to inspect its children.

![Sprint view with the Pace panel burndown and cumulative flow charts](images/progress.png)

## Forecasts

adomap shows two completion estimates for an epic or initiative. Because they use different methods, getting different answers is normal. Each label states which method it used, and what appears on screen depends on **Scope**:

- **Simple average**: appears on a **Rollup** group line. It divides remaining work by the average done per finished sprint, with no spread. With one team selected, it shows sprints only (for example, `≈ 8 sprints left (simple average: 59 pts remaining, avg 7.9 pts/sprint)`). In **Whole project** scope, it shows a calendar date (for example, `≈ done by 3 Apr 2027, each team at its own pace (...)`).
- **Pace simulation**: click **Forecast** on a **Rollup** group row, or open any epic or feature in the side panel and choose **Forecast -> Show forecast**. It runs a Monte Carlo simulation over past sprints' velocities. The **Forecast** button shows the 50% estimate, labelled `(50%, pace simulation)`. With one team selected, it shows a sprint with no date (for example, `≈ Sprint 16 (50%, pace simulation)`). In **Whole project** scope, it shows a calendar date (for example, `≈ 1 May 2027 (50%, pace simulation)`). The side panel shows both the 50% and 85% outcomes (sprints with end dates for one team, or calendar dates across teams).
- **Whole project scope**: each team runs at its own pace on its own sprints, and outcomes are calendar dates. The project date is when the last team finishes. A team with fewer than 3 finished sprints with dates (or no points done) counts at the default team's pace, with a note.
- **Points on a lower level**: when **Cards** is set to a level without story points (such as Features) and a level below carries points (such as Stories), forecasts and pace charts use the lower level's points automatically. In **Sprint**, the header, **By group**, and **Plan** lines also count those points, and the toolbar totals show the lower level name in parentheses (for example, `(Stories)`).
- **Projects without history**: when none of the recent sprint starts have history (for example, a freshly imported project), forecasts still run from the points left now using the pace of finished sprints (at least 3 finished sprints with dates), without drawing a past remaining line. Items closed after their sprint ended do not count as done in that sprint, so an import that sets every closed date to the import day yields no pace and no forecast dates.

![Forecast chart showing remaining points and likely completion dates](images/forecast.png)

## Plan: Waves and Roadmap

These views answer: in what order can work run, and when is it planned?

- **Waves**: shows what can start now and what waits on what. By default, waves order open work only: a link stops blocking once either linked item itself is done (completed or removed), and a link to a task inside a story follows the task, not the story. When that open item sits in a finished card, the Waves card, its tooltip, and the side panel name it. A loop is a cycle only when all its links are open. **Ready only**, planning conflicts, **Held up** in **Attention**, critical path, and **Table** use the same rule. Without a limit, wave 1 is the cards that can start now. **Done cards** is off at first and hides done cards; when **Status** is **Done**, done cards show and **Done cards** is locked, and setting the filter back restores your choice, the same as **Show done** on **Roadmap**. **Unlinked cards** hides cards without dependency links until you turn it on; when only such cards are left, the board says so and offers to show them. When **Done cards** is on, waves instead follow the whole chain, including finished work, as a historical order, and cycles count every loop. Wave numbers on **Roadmap**, **Table**, the side panel, and the CSV always count open work only. You can set a per-wave limit in cards or points to see which work defers to later waves. Double-click a card to open the work item in Azure DevOps; a single click opens the side panel.
- **Roadmap**: shows when each piece of work is planned, sprint by sprint, plotting each card as a bar across iterations with completion fill, target-date markers, blocked and external-dependency badges, and an unplanned column. Cards are grouped under **Rows** items, including in team lanes; each group header stays in view while scrolling, and selecting it opens the item. **Show done** is off at first and hides done cards; when **Status** is **Done**, done cards show and **Show done** is locked, and setting the filter back restores your choice.
  - **Sprint placement**: a card with planned open or done items below spans from their first to their last sprint, whatever its own sprint is. Without planned items below, it sits in its own sprint if it has one. The hatched box in **Unplanned** counts open items without an iteration. A card can show both a bar and a hatched box, or only the box when it has no bar. Removed items do not count. In **Whole project** scope without extra lanes, columns are the default team's sprints (labelled with that team's name), and other teams' cards are placed by their sprint dates.
  - **Dependency lines**: hover, focus, or select a card to draw its dependency chain, or click **All arrows** to draw every line. Planning conflicts are flagged on bars and lines (**No sprint yet**, **Same sprint**, **Too early**), with a count button (**N planning conflicts**) in the toolbar that steps through them. The side panel shows the same conflicts under each link in **Waits on** and **Blocks**, whichever tab opened it, including between two cards in one lane (lanes draw only links between lanes). With team lanes loaded, **Roadmap** and the side panel compare sprints by their dates.
  - **Wave badges**: every card shows its wave at the end of its title, including in team lanes: **W1**, **W2**, and so on. A card in a dependency cycle shows **Cycle**. A card that depends on a cycle has no wave and shows **After cycle**. Wave badges always count open work only, even when **Done cards** is on in **Waves**. If the project has no dependencies, no wave badges appear.
  - **Folding groups**: click the arrow in a group header to fold or open that group. Use **Collapse all** and **Expand all** in the toolbar to fold or open all groups. In team lanes, folding a group folds it in every lane where it appears. Folded groups apply only to **Roadmap** (team lanes included) and are remembered per project on this computer. Selecting a card from another view, or stepping to a planning conflict, opens its group. Arrows to cards in a folded group are not drawn. Folding a group does not change the toolbar's **N of M** count, or the header's card count and percentage.
  - **Card tooltips**: hover a card's bar or **Unplanned** box (including in team lanes) for a tooltip with its title in bold, ID, state badge, assignee (**Unassigned** when nobody), points if set, and percent done, then quieter lines showing blocked count, external dependencies, and open items without an iteration, with the planning conflict count among them only in team lanes. With team lanes, the quieter lines also name its team and show what it waits on and holds up. Without team lanes, the tooltip has a heading with the number of planning conflicts (for example, **2 planning conflicts**) and, under it, one line per conflict: **Waits on** or **Holds up**, the ID and title of the other card, and the kind (**Same sprint**, **Too early**, or **No sprint yet**). A long title is cut so that the kind stays readable. With team lanes, it gives only the number. The **needs N** and **blocks N** marks on a bar in team lanes have their own tooltip that lists the cards the same way, with the team in front. A list shows five cards at most and then **and N more**. Hover a card's title for its full title only. In **Waves**, cards get the same tooltip without percent done; its quieter lines show the wave, ready to start, deferred, and what it waits on. Tab to a card to show its tooltip and press Escape to close it. Select a card to see its state, assignee, and points in the side panel as well. Double-click a card's title, bar, or **Unplanned** box (also in team lanes) to open the work item in Azure DevOps.
  - **Undated sprints**: an undated sprint that no card uses gets no column, even between two used sprints that a bar crosses. This applies on **Roadmap** and in team lanes. Column order in the iteration tree does not show time, so **Too early** needs dates on both sprints. **Same sprint** needs dates, or both cards in the same single sprint. When a card uses both dated and undated sprints, adomap judges conflicts on its dated sprints. **No sprint yet** still flags a planned card that waits on an unplanned one.
  - **Projects without sprint dates**: when no iteration has dates, each used iteration gets an equal-width column, followed by **Unplanned**. Columns follow the project's iteration tree in Azure DevOps, not time. That tree can mix or separate the sprints of several teams, so a column further right is not necessarily later. Header dates, past and current sprint shading, the today line, and target-date markers are hidden. Set start and finish dates on at least one iteration in Azure DevOps to show the dated timeline.
- **Satisfied links**: a dependency arrow draws dotted and lighter when every link behind it is satisfied: either linked item is itself done (completed or removed), so the link no longer blocks. This applies on **Waves** and **Roadmap** (including team lanes), in normal, highlighted, and **All arrows** modes. In the side panel's **Waits on** and **Blocks** lists, satisfied links carry a muted note underneath.
- **Links through items inside cards**: in the side panel's **Waits on** and **Blocks** lists, a link that runs through an item inside a card names that item and number under the listed card. When only the listed card holds an item, the line is `through #29 Task title`. When the open card holds an item, `in this card` stands at the end of the line, as in `through #29 Task title in this card`, or `through #29 Task title and #30 Task title in this card` when both cards hold an item. The number opens the item in the side panel. A link between the cards adds no line. Up to three lines show, then `and N more`. When the listed card is finished but an item inside it remains open, **Waits on** names that item in the `still open` line. The through line below names only the waiting item inside the card you have open. If the link ends on that card itself, only the `still open` line appears. **Blocks** has no `still open` line and keeps the through line.

![Roadmap view showing story bars and dependency lines across sprints](images/plan.png)

### Team lanes on the Roadmap

Open **Lanes** next to **Scope** in the header to pick up to 5 extra teams (6 teams total, including the primary team) and choose **Apply**.

- **Stacked lanes**: each selected team appears as a stacked lane on its own sprints along a shared date axis.
- **Undated and unplanned columns**: undated iterations that cards use (such as **Later**) and **Unplanned** appear as columns after the dated sprints. When no iteration has dates, all lanes share those equal-width columns, with iteration names in the top row.
- **Other lane**: in **Whole project** scope, cards owned by teams outside your selection appear in an **Other** lane.
- **Cross-lane dependencies**: dependency lines draw between lanes and highlight planning conflicts.
- **Scope across views**: with extra team lanes loaded, **Roadmap** and the side panel cover all loaded teams; **Attention** (including **Held up**) still lists the team in **Scope** only.

![Roadmap view with stacked team lanes on a shared date axis](images/roadmap-lanes.png)

### Links to hidden items

adomap also tracks dependency links that end on items it does not show, such as types hidden in the profile or not on any level (most often tasks, since the built-in presets hide Task). On refresh, it runs one link query for the project's open dependency links, using only link types listed as dependencies in the profile. Only links involving those hidden items lead to more loading.

- **How they affect cards**: a card waiting on an open task inside another card is no longer shown as ready, and two linked tasks in two cards link those two cards. As before, a link stops blocking once either linked item is done.
- **Where this applies**: **Waves**, **Roadmap**, **Attention** (including **Held up**), **Table**, critical path, the side panel, **Ready only**, planning conflicts, and the **Held up** widget, across the desktop app, the web extension, and `adomap-mcp`.
- **No extra cards or counts**: these items never become cards or rows and never change a count, points, a percentage, or a chart. They are named only where adomap says what a card waits on or blocks, such as `#12, still open in finished #8` or a side panel `through` line, and selecting the ID there opens the item in the side panel.
- **Parent must be in scope**: the item counts through its card, so its parent must be loaded. If the parent is outside the selected team, area path, WIQL filter, or project, or the item has no parent, the link does not hold the card back, the same as a link to a card outside the selection.
- **Query limit and fallback**: if the server refuses the query or it matches more than 20,000 links, a warning appears, everything else still loads, and a card waiting only on such an item can show as ready.
- **Sprint burndown**: the burndown is the only chart that judges links from history. Its split into ready, in progress, and "blocked or waiting", and its daily list of cards that became blocked or waiting, do not count links to items whose type is hidden in the profile. A story waiting only on such a task is therefore not in the burndown's "blocked or waiting" part, for past days or for today, while the other views show it as waiting. The burndown's totals and line are not affected.

## Act: Attention

This view answers: what needs action this week, and what is stuck?

- **Attention**: shows items that need action in one list, one row per item, with filters across the top. Each filter shows the columns that fit it. Five smaller checks group into one filter when they have no matches (for example, **5 checks with 0**): **Not started**, **Done late**, **Missing assignee**, **Parent and child disagree**, and **Blocked without a reason**. **Held up**, **Late**, **Stale**, **Missing estimate**, and **Orphans** stay visible with 0.
  - **One team**: every filter lists only the items of the team picked in **Scope**. Pick **Whole project** in **Scope** to see all teams. When other teams are loaded with **Lanes** and **Scope** is a single team, a small note names that team. It appears under the filters in **Attention** and above the cards in **Overview**. It says that the items listed and counted are only that team's. In **Attention**, the **Waiting on it** column can also count and name items of other loaded teams that wait for an item of this team. Load other teams with the **Lanes** button in the header next to **Scope**, available from every tab. The **Roadmap** is where the lanes are drawn.
  - **All**: lists each item once with all its reasons (**Why it is here**). Rows sort by the most open items waiting on them (**Waiting on it**), then the most days late, then the longest without a change (in-progress items only).
  - **Held up**: shows two lists, longest held first: blocked items (with their reason, age, and downstream impact) and open external dependencies. **Waiting on it** counts open items depending on the item; **Open below** counts open work underneath it.
  - **Late**: flags open items past their target date. Without a target date, an item is late once its sprint ends. An item with a later target date in an ended sprint is not late, but appears as **Left in Sprint 7** (with its sprint name). Open items with neither a target date nor a dated sprint are counted under the list as unknown. **Rollup** counts late items by the same rule.
  - **Stale and other checks**: **Stale** finds in-progress items unchanged for **7 d**, **14 d**, or **30 d**. **Missing estimate** skips a card when work below it already has points. Other checks cover **Orphans**, **Not started**, **Done late**, **Missing assignee**, **Parent and child disagree**, and **Blocked without a reason**.
  - **What's next and Nearly done**: these are ideas rather than problems, so they stay out of **All**. **What's next** lists ready cards not in a sprint. **Nearly done** lists open parent items above the stories that are at least 80% done.
  - **Snooze**: hides an item from the other filters **Until next sprint** (or **Until this sprint ends** if no later dated sprint exists), **Until it changes**, or **For 2 weeks**. Changes to items below it do not count as a change. Open **Snoozed** to see hidden items or choose **Bring back now**. Snoozes stay in this browser or app for this project only: colleagues do not see them, nothing is written to Azure DevOps, and **Overview** still counts snoozed items.
  - **Profile settings**: blocked checks need blocked states or **Blocked flag (Yes/No)** set in **Profile**, and dependency checks need external dependency types. The page tells you when a check cannot run.

![Attention view with the Held up filter showing blocked items and open external dependencies](images/act.png)

## Items: Table

This view answers: how do I sort, search, and look up every card in one list?

- **Table**: shows all matching cards in a sortable table with ID, title, type, group, state, iteration, assignee, points, priority, wave, and **Waits on** (only what still holds the card back; an open item inside a finished card shows as `#12 in finished #8`). Click an ID to open the item in Azure DevOps.

![Table view listing work items with status, iteration, assignee, and dependencies](images/table.png)

## Export

- **CSV and clipboard**: in **Table** and in any Pace chart's **Show table** view, choose **Export CSV** (UTF-8 with byte order mark for Excel) or **Copy** (tab-separated for spreadsheets). The desktop app opens a Save dialog; the web extension downloads the file.
- **Snapshot JSON**: run `adomap-cli export --format json` to print the current project snapshot as JSON ([cli.md](cli.md#export)).

![Export controls on the Table view](images/export.png)

## Dashboard widgets (web extension)

When using the web extension, you can add three read-only widgets to any Azure DevOps project dashboard: **Sprint burndown**, **Sprint summary**, and **Held up**. When a sprint has no history yet, the burndown shows "No history for this sprint yet." See [extension/overview.md](../extension/overview.md#dashboard-widgets) for widget sizes and details.

![Dashboard widgets showing Sprint burndown, Sprint summary, and Held up](images/widgets.png)
