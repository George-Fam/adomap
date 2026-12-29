# Views

What each view in adomap shows and which question it answers.

## Toolbar and scope

Use the header at the top to switch projects (**Projects** or the project switcher when you track two or more projects) and switch between **Whole project** and a single team (**Scope**). On **Roadmap**, use **Lanes** next to **Scope** to add extra teams. The header also shows when data was last loaded (**Fetched N min ago**; hover for the exact time). **Profile** opens with its sections closed. Dates across views use one format, for example `28 Dec 2026` (omitting the current year).

Tabs sit in one row: **Overview**, **Sprint**, **Rollup**, **Waves**, **Roadmap**, **Attention**, and **Table**. On tabs other than **Overview**, pick **Rows** (where grouped) and **Cards** levels from your profile, search by title or `#id`, and open **Filters** (with a count of active filters) for status, **Ready only**, and priority. In narrow windows (such as the extension inside Azure DevOps), **Rows** and **Cards** move into **Filters** too; search stays visible. Click any card or row to open its details panel.

adomap remembers your last view, levels, filters, chosen sprint, folded groups, **Focus** in **Waves**, and **Sprint charts** choices per project in local storage. A new project opens on **Overview**.

The former **Map** and **Blockers** tabs are gone in both the desktop app and the web extension. **Roadmap** has everything planned by sprint (groups, wave badges, dependency arrows, and planning conflicts). **Attention**'s **Held up** filter has the two lists from **Blockers**. If your last view was **Map**, you start in **Roadmap**. If it was **Blockers**, you start in **Attention** with **Held up** selected. adomap keeps the filters, levels, and folded groups you chose.

## Overview, Sprint, and Rollup

These views answer: where does the project stand, how is the sprint going, and how much is done?

- **Overview**: shows a **Status** list with five rows (**Sprint pace**, **Held up**, **Late**, **Stale**, and **Done so far**). Each row gives an answer, the worst case, and a link to its tab (**Sprint**, **Attention**, or **Rollup**). **Sprint pace** says **Behind usual pace**, **Usual pace**, or **Ahead of usual pace**; a late critical path appears as a separate **Critical path is late** line. Beside **Status** sit [Needs attention and What changed](#needs-attention-and-what-changed). When **Scope** is one team and other teams are loaded with **Lanes**, a note above names that team.
- **Sprint**: starts with one summary card: done of committed work (including **Done late** for work closed after sprint end, plus removed work), **Time left**, **Pace**, and **Backlog forecast**. Short warnings such as **No pace of its own: \<team\>** and **Mixed units across teams** appear beside the forecast. For a sprint other than the one **Overview** compares, **Pace** loads when you select **Check usual pace** or open **Sprint charts**. Each team's unit and **Change** sit under **Units and counting** inside the card. Below it are **By group**, **Carried over** (for finished sprints), **Plan**, and a closed **Sprint charts** panel with five charts: burndown, cumulative flow, velocity, Monte Carlo forecast, and critical path.
  - Each chart has one line about what it shows. Its method, unit note, and settings (**Points** or **Count**, **Working days only**) sit under **About this chart**.
  - In **Whole project** scope, **Velocity** shows an **All teams** chart first on the default team's sprints, with bars stacked by team in the same colours as the Roadmap team lanes. Per-team charts sit under a collapsed **By team** section.
  - The burndown starts in the team's unit. Choosing **Points** or **Count** under **About this chart** changes only your view of this chart, without fetching again, and is remembered per project. Choosing the team's unit again, or using **Change**, clears this personal choice.
  - History fetches are cached per scope so repeat opens are faster. For a sprint with mid-sprint imports, the burndown draws from the first day with data and shows a "No history before" note.
- **Rollup**: shows one table with **State**, **Progress**, **Items**, **Points**, **Needs a look**, **Sprints**, and **Finish**. The **Finish** column shows a simple average (named beside the card count as **Finish: simple average, if groups keep their share of time**), with **borrowed pace** and **N items left out** under the date when they apply, and a **Forecast** button for the pace simulation (see [Forecasts](#forecasts)). The full estimate sentence is in the tooltip and under **How this is counted**. A row shows points only when its totals include them. A narrow window merges or drops columns. Expand a group or card to inspect its children.

  Each card counts the items below it, stopping at another card. That nested card counts its own work separately, so group totals count each item once. If no work remains after excluding nested cards and their items, the card counts itself.

  With one team in **Scope**, epics and features of other teams keep their row when they hold work of the team, but the counts, points, flags and estimates leave these items out. Their rows still show whether they are blocked or late themselves.

**Current sprint**: every view, widget and MCP tool uses the same one. It is the sprint that runs now. When two sprints of a team overlap, the one that started first is current, as in Azure DevOps. When none runs, **Sprint** and **Overview** show the last one that started. In **Whole project** scope, each team has its own current sprint: **Sprint** and **Overview** open on the default team's, and lists such as **Not started** and **Done late** in **Attention** use the current sprint of the item's [own team](#forecasts). Work done so far in every running sprint counts in **Velocity**.

![Sprint view with Sprint charts showing burndown and cumulative flow](images/progress.png)

## Needs attention and What changed

These two panels beside **Status** on **Overview** answer: where am I needed, and what changed since I last looked?

**Needs attention** shows the top five items of **Attention**, in the same order, with reasons and assignee. Snoozed items stay hidden. Toolbar filters do not apply. Select **See all** to open **Attention**.

**What changed** stands below **Needs attention**:

- It compares the project with its state when you last selected **Mark as read**. The date and time are beside the title. A refresh does not clear the list.
- The first time, there is nothing to compare with. Select **Mark as read** to start.
- The list shows finished items, items added to a current sprint, items moved to another sprint or to **Later** (no sprint, or a sprint without dates), changed estimates, new items, and items that are blocked, unblocked, reopened or removed. It also shows other state and type changes. An item with several changes is on several lines.
- **No longer in this list** means that the item was deleted, is in another team now, or is open and went into a state that the profile hides. When such an open item leaves the hidden state, it is **new** again. A finished or removed item stays in the list, also in a hidden state.
- Select a number to open the item. Long lines show the first five numbers. Select **and N more** to see the rest.
- The list covers the team in **Scope**, or the whole project. Each has its own **Mark as read**. Lanes, filters and **Cards** do not change the list.
- If adomap is open in a second browser tab, that tab uses the new reading at its next refresh.
- After a change of the profile or the project filter, the panel says **Cannot assess**. Select **Mark as read** to start again.

**Forecast** in this panel shows the date by which the work is 50% likely done, and the date it was. The days between them have two parts:

- **Item changes**: the items are different, for example finished, new, or with another estimate.
- **New pace history**: the team's pace is different, or time passed.

Dates move by whole sprints, so a small change can show no days. This forecast always counts [one level](#points-or-count), and names it when **Cards** shows another level. It needs no extra request.

The copy for this comparison stays on your computer. It has sprint and team names, and sprint paths contain the project name. It has no item titles and no user names. There is one copy per project and team. See [Where data is stored](architecture.md#where-data-is-stored).

- **Web extension**: the copies stay in your browser, at most 20. Another account never sees them, but they are not deleted when you change the account. To delete them, clear the site data in your browser.
- **Desktop app**: the copies stay beside the app's saved data, for at most 10 teams per project. They are deleted when you save a new token, forget it, or sign in again, and when you remove the project. After that, the panel starts again as on the first visit. A sign-in with `adomap-cli` deletes them too, if it has the same version as the app. With a **Kerberos ticket**, adomap does not notice when you use `kinit` as another person on the same operating system account: the panel then compares with the earlier person's copy. Select **Mark as read** to start again.

## Order of groups and cards

**Rollup**, **Roadmap** and **Waves** follow the order of your backlog in Azure DevOps:

- Groups follow the backlog order, and so do the cards inside a group.
- **Roadmap** first sorts the cards of a group by the sprint they start in. Cards that start together follow the backlog order.
- **Waves** first places linked cards near each other. The waves themselves come from the links.
- Items without a place in the backlog come last, by ID.

The order comes from the **Backlog rank** field in **Profile**. adomap detects it for your process: Stack Rank or Backlog Priority. Without this field, the order is by ID. **Table** opens sorted by **State** (what is left first, done last), breaking ties by group, sprint, wave, and ID. **Attention** has its own order.

## Points or count

adomap chooses a unit for each team and shows why under **Units and counting** in **Sprint**. This applies to all five **Sprint charts** and the **Sprint** summary, **By group**, and **Plan** lines. It also applies to **Overview** sprint pace, **Rollup**'s simple average, side panel forecasts, dashboard widgets, and MCP tools.

**Automatic** uses completed items from the team's last 6 finished sprints, at the one level that counts (see below). At least 10 finished items and 80% with points are needed to use **Points**. A team in points returns to **Count** only below 70% or with fewer than 5 finished items.

The running sprint does not count. Without a finished sprint with dates, adomap uses completion dates from the last 12 whole weeks. Weeks start on Monday (UTC); the running week does not count. Without completion dates, it uses all completed items. The same limits apply.

adomap applies this rule to each finished sprint or whole week in the fetched data; it stores no automatic choice. Filters and the **Cards** level do not affect it.

**One level counts**: the level where most items have points, for example Stories. When two levels have the same number of items with points, the higher one counts. Points on other levels are not added, so a feature with 100 points and stories with 40 shows 40. This level is the same for every choice in **Cards**, in points and in count. It applies to the unit, the summary and charts of **Sprint** except critical path, the forecasts, the points and estimates in **Rollup**, **Done so far**, the points in the toolbar, the widgets and the report. When **Cards** shows another level, adomap names the counted one, for example **Counted level: Stories** or `(Stories)`. The number of items in **Rollup** still counts every item below. The **Rollup** progress bar, the percent done in **Roadmap**, and **Nearly done** use the points of this level below the item, not its own, and items when none of them has points. When no item has points, the charts count the cards shown.

**External dependencies** (the types marked as external in **Profile**) have no say in the unit or the level, because the team does not estimate them. They are not named as items without points, and **Missing estimate** skips them. In count they are items like all others.

**Count** gives every measured item 1, estimated or not. It never uses hours. Without a points field, or with no cards with points, all teams use count.

Each chart's **About this chart** panel notes the unit it uses. Choose **Change** beside a team's unit under **Units and counting** to select **Automatic**, **Points**, or **Count**. This saves with project settings: on this computer in the desktop app, or shared with everyone opening the web project. Changing it fetches no data again.

For **Whole project**, teams with too few finished cards have no say in the unit while open work has points. When no open work has points, they count towards the choice and the project uses count. If the other teams differ, the project uses count. **By team** charts keep each team's unit.

## Forecasts

adomap shows two completion estimates for an epic or initiative. Because they use different methods, getting different answers is normal. Each label states its method. Both start with the [team unit](#points-or-count), with the exceptions below. What appears on screen depends on **Scope**:

- **Simple average**: appears in the **Finish** column of **Rollup**. It divides remaining work by the average done per finished sprint, with no spread. A group with no points on its open work is estimated in items, even if points were chosen by hand. In count, it always counts items at the level carrying points. With one team selected, the cell shows sprints (for example, `≈ 8 sprints`). In **Whole project** scope, it shows a date (for example, `3 Apr 2027`). There, a team that has finished nothing in the group, or has fewer than 3 finished sprints with dates, uses the pace of another team in the group (labelled **borrowed pace** under the date): the default team's when it has one there, or else that of the team that finished the most there. The tooltip and **How this is counted** hold the full sentence naming both teams. When there is no pace to use, the cell says **No estimate**, with the reason and open work in the tooltip.
- **Pace simulation**: click **Forecast** on a **Rollup** group row, or open any epic or feature in the side panel and choose **Forecast -> Show forecast**. It runs a Monte Carlo simulation over past sprints' velocities. The **Forecast** button shows the 50% estimate, labelled `(50%, pace simulation)`. With one team selected, it shows a sprint with no date (for example, `≈ Sprint 16 (50%, pace simulation)`). In **Whole project** scope, it shows a calendar date (for example, `≈ 1 May 2027 (50%, pace simulation)`). The side panel shows both the 50% and 85% outcomes (sprints with end dates for one team, or calendar dates across teams).
- **Whole project scope**: each team is simulated on its own sprints. Teams combine by date; points and items are never added. The project date is when the last team finishes. A team with fewer than 3 finished sprints with dates, or nothing done in them, borrows the default team's pace. When the default team is in points, each of these items without points counts as the average points of one of the default team's finished items, from the sprints that the [unit rule](#points-or-count) looks at. Estimates that exist stay in use. A note names the team, the number of items and the average. A team in points is measured in items when none of the open work at its pace has points.
- **Which team an item belongs to**: in **Whole project** scope, each item belongs to one team, for velocity, the unit and the forecast. It is the team whose sprint the item is in. When several teams have that sprint, the one team among them whose area holds the item counts it. If the area does not settle it, the default team counts the item when it has the sprint too. Otherwise it is the first of these teams in the order of Azure DevOps. A team whose area holds the item comes before the others. An item in no sprint, or in one without dates, belongs to the team whose area holds it. When that area belongs to several teams, or to none, it belongs to the default team. An item in the sprint of another team counts for that team here, but not when you choose that team in **Scope**, because then only its own area is loaded.
- **Projects without history**: when none of the recent sprint starts have history (for example, a freshly imported project), forecasts still run from the work left now using the pace of finished sprints, without drawing a past remaining line. Items closed after their sprint ended do not count as done in that sprint, so an import that sets every closed date to the import day yields no pace and no forecast dates.

A forecast in points can only use work that has points. Its dates leave out open items without points. adomap shows how many: beside the **Sprint** forecast, under the **Rollup** finish date, and in tooltips. When the total is in items, it still counts them.

A single team in points gets no forecast when its only open work is items without points. The text gives their number.

![Forecast chart showing remaining points and likely completion dates](images/forecast.png)

The default team's own items without points are not guessed: they stay out of the dates and are named.

**Count forecasts** use the same simulation. Each simulated sprint draws the number of items completed in one past sprint. They need at least 3 finished sprints with dates, as points forecasts do.

## Waves and Roadmap

These views answer: in what order can work run, and when is it planned? Waves orders cards by their links, so all the pieces matter, even a small task inside a story. Use arrow keys to move between cards on both boards.

- **Waves**: shows the order set by links and what waits on what. By default, waves order open work only: a link stops blocking once either linked item itself is done (completed or removed), and a link to a task inside a story follows the task, not the story. When that open item sits in a finished card, the Waves card, its tooltip, and the side panel name it. A loop is a cycle only when all its links are open. **Ready only**, planning conflicts, **Held up** in **Attention**, critical path, and **Table** use the same rule. Without a limit, wave 1 holds cards that wait on no other open card. They can still be Blocked. **Show done** is off at first and hides done cards; when **Status** is **Done**, done cards show and **Show done** is locked, and setting the filter back restores your choice, the same as on **Roadmap**. **Unlinked cards** hides cards without dependency links until you turn it on; when only such cards are left, the board says so and offers to show them. When **Show done** is on, waves instead follow the whole chain, including finished work, as a historical order, and cycles count every loop. Wave numbers on **Roadmap**, **Table**, the side panel, and the CSV always count open work only. You can set a per-wave limit in cards or points to see which work defers to later waves. Double-click a card to open the work item in Azure DevOps; a single click opens the side panel.
  - **Focus** shows one card and its full chain before and after it.

    **Start and leave:** Use **Focus** in the toolbar. It starts by itself above 40 visible cards until you switch it yourself. adomap then remembers on or off for each project on this computer or browser. Leaving Focus counts as switching it off, and the switch in the toolbar always counts. Leave with **Back to board (Escape)** or Escape; close the side panel first if open. Entering by hand sets zoom to 100%. Leaving restores the whole board's last zoom, position and settings, even after automatic focus.

    **Chain row:** Without a chosen card, Focus opens the chain spanning the most waves. Ties use that chain's points, including within a group. **chain 1 of 4** shows its rank. The row takes the first or chosen card's name. **Rows** returns when you leave; wave numbers and limits stay unchanged. A hidden card stays chosen, and the chain continues through it. If the whole chain is hidden, the board says so and offers **Clear filters**; other matching groups remain below. If refresh or a card-level change removes the chosen card, the longest chain opens and screen readers announce the change.

    **Counts and folded groups:** The toolbar total includes all open cards, even those hidden by filters. Every open card and link that still blocks counts once: in the chain row, its hidden counts, or the lines below. The toolbar labels hidden counts **hidden in this chain**. Other linked groups fold into lines counting cards, points, waves and internal links, plus **links to this chain** when any exist. Each **Focus** button opens that group's longest chain. The list starts with 20 groups; **Show next** adds up to 20 more. A separate line counts cards without open links, or without any links when **Show done** is on. The last line counts everything else hidden: **hidden outside this chain**. Chain cards also explain hidden links by reason: done cards, search or filters, or folded groups.
  - In Waves, the side panel offers **Focus on this chain** for cards with links. For a done card, this also turns **Show done** on. This is one look at one chain, and adomap does not remember it. Leaving it goes back to what you saw before: with **Back to board (Escape)** to the whole board, or with **Back to the chain before (Escape)** to the chain that was in focus.
  - **How to read Waves** explains that links set the order: each card comes after the cards it waits on. Wave 1 has **no open dependencies**, but cards can still be Blocked. Wave limits can move cards with no dependencies later. **Focus** in the toolbar shows one chain of linked cards at a time, and adomap remembers for each project whether you left it on or off. Choose **Got it** to keep the introduction closed on this computer or browser.
- **Roadmap**: shows when each piece of work is planned, sprint by sprint, plotting each card as a bar across iterations with completion fill, [target marks](#target-dates-and-dependency-risk), blocked and external-dependency badges, and an unplanned column. Cards are grouped under **Rows** items, including in team lanes; each group header stays in view while scrolling, and selecting it opens the item. **Show done** is off at first and hides done cards; when **Status** is **Done**, done cards show and **Show done** is locked, and setting the filter back restores your choice.
  - **Sprint placement**: a card with planned open or done items below spans from their first to their last sprint, whatever its own sprint is. Without planned items below, it sits in its own sprint if it has one. The hatched box in **Unplanned** counts open items without an iteration. A card can show both a bar and a hatched box, or only the box when it has no bar. Removed items do not count. In **Whole project** scope without extra lanes, columns are the default team's sprints (labelled with that team's name), and other teams' cards are placed by their sprint dates. When a bar is scrolled out of view, a button at the edge of the row names its sprint and scrolls to it.
  - **Sprint order**: columns keep the iteration tree order when dated sprints already follow start date, then finish date. Otherwise, dated sprints come first, sorted by start date, then finish date. Undated sprints follow in tree order. **Rollup** sprint ranges use the same order.
  - **Dependency lines**: hover, focus, or select a card to draw its dependency chain, or click **All arrows** to draw every line. A problem link carries a label beside the bar (**No sprint yet**, **Same sprint**, **Too early**). The **N planning conflicts** button in the toolbar opens a list of conflicts; choosing one goes to the card. When filters hide some cards, the menu says how many conflicts are not listed. The side panel shows the same conflicts under each link in **Waits on** and **Blocks**, whichever tab opened it, including between two cards in one lane (lanes draw only links between lanes). With team lanes loaded, **Roadmap** and the side panel compare sprints by their dates.
  - **Wave badges**: every card shows its wave at the end of its title, including in team lanes: **W1**, **W2**, and so on. A card in a dependency cycle shows **Cycle**. A card that depends on a cycle has no wave and shows **After cycle**. Wave badges always count open work only, even when **Show done** is on in **Waves**. If the project has no dependencies, no wave badges appear.
  - **Folding groups**: click the arrow in a group header to fold or open that group. Use **Collapse all** and **Expand all** in the toolbar to fold or open all groups. In team lanes, folding a group folds it in every lane where it appears. Folded groups apply only to **Roadmap** (team lanes included) and are remembered per project on this computer. Selecting a card from another view, or choosing a planning conflict, opens its group. Arrows to cards in a folded group are not drawn. Folding a group does not change the toolbar's **N of M** count, or the header's card count and percentage.
  - **Card tooltips**: hover a card's bar or **Unplanned** box (including in team lanes) for a tooltip with its title in bold, ID, state badge, assignee (**Unassigned** when nobody), points if set, and percent done, then quieter lines showing blocked count, external dependencies, and open items without an iteration, with the planning conflict count among them only in team lanes. With team lanes, the quieter lines also name its team and show what it waits on and holds up. Without team lanes, the tooltip has a heading with the number of planning conflicts (for example, **2 planning conflicts**) and, under it, one line per conflict: **Waits on** or **Holds up**, the ID and title of the other card, and the kind (**Same sprint**, **Too early**, or **No sprint yet**). A long title is cut so that the kind stays readable. With team lanes, it gives only the number. The **needs N** and **blocks N** marks on a bar in team lanes have their own tooltip that lists the cards the same way, with the team in front. A list shows five cards at most and then **and N more**. Hover a card's title for its full title only. In **Waves**, cards get the same tooltip without percent done; its quieter lines show the wave, ready to start, deferred, and what it waits on. Move to a card with Tab or the arrow keys to show its tooltip, and press Escape to close it. Select a card to see its state, assignee, and points in the side panel as well. Double-click a card's title, bar, or **Unplanned** box (also in team lanes) to open the work item in Azure DevOps.
  - **Undated sprints**: an undated sprint that no card uses gets no column, even between two used sprints that a bar crosses. This applies on **Roadmap** and in team lanes. Column order in the iteration tree does not show time, so **Too early** needs dates on both sprints. **Same sprint** needs dates, or both cards in the same single sprint. When a card uses both dated and undated sprints, adomap judges conflicts on its dated sprints. **No sprint yet** still flags a planned card that waits on an unplanned one.
  - **Projects without sprint dates**: when no iteration has dates, each used iteration gets an equal-width column, followed by **Unplanned**. Columns follow the project's iteration tree in Azure DevOps, not time. That tree can mix or separate the sprints of several teams, so a column further right is not necessarily later. Header dates, past and current sprint shading, the today line, and target-date markers are hidden. Set start and finish dates on at least one iteration in Azure DevOps to show the dated timeline.
- **Satisfied links**: a dependency arrow draws dotted and lighter when every link behind it is satisfied: either linked item is itself done (completed or removed), so the link no longer blocks. This applies on **Waves** and **Roadmap** (including team lanes), in normal, highlighted, and **All arrows** modes. In the side panel's **Waits on** and **Blocks** lists, satisfied links carry a muted note underneath.
- **Links through items inside cards**: in the side panel's **Waits on** and **Blocks** lists, a link that runs through an item inside a card names that item and number under the listed card. When only the listed card holds an item, the line is `through #29 Task title`. When the open card holds an item, `in this card` stands at the end of the line, as in `through #29 Task title in this card`, or `through #29 Task title and #30 Task title in this card` when both cards hold an item. The number opens the item in the side panel. A link between the cards adds no line. Up to three lines show, then `and N more`. When the listed card is finished but an item inside it remains open, **Waits on** names that item in the `still open` line. The through line below names only the waiting item inside the card you have open. If the link ends on that card itself, only the `still open` line appears. **Blocks** has no `still open` line and keeps the through line.

![Waves view with Focus on one chain of three cards and the other groups folded below](images/waves-focus.png)

![Roadmap view showing story bars and dependency lines across sprints](images/plan.png)

### Team lanes on the Roadmap

On **Roadmap**, open **Lanes** next to **Scope** in the header to pick up to 5 extra teams (6 teams total, including the primary team) and choose **Apply**.

- **Stacked lanes**: each selected team appears as a stacked lane on its own sprints along a shared date axis. Overlapping sprints appear on separate lines within the lane. Sprints that share only a boundary day can use the same line.
- **Undated and unplanned columns**: undated iterations that cards use (such as **Later**) and **Unplanned** appear as columns after the dated sprints. When no iteration has dates, all lanes share those equal-width columns, with iteration names in the top row.
- **Other lane**: in **Whole project** scope, cards owned by teams outside your selection appear in an **Other** lane.
- **Cross-lane dependencies**: dependency lines draw between lanes and highlight planning conflicts.
- **Scope across views**: with extra team lanes loaded, **Roadmap** and the side panel cover all loaded teams; **Attention** (including **Held up**) still lists the team in **Scope** only. With one team chosen, the page header totals and **Done so far** count only that team's own cards. Parent items from other teams can load with the team's work to keep the tree complete. **Table** still lists these parents at the chosen **Cards** level, but those totals exclude them.

![Roadmap view with stacked team lanes on a shared date axis](images/roadmap-lanes.png)

### Links to hidden items

adomap also tracks dependency links that end on items it does not show, such as types hidden in the profile or in the project, or not on any level (most often tasks, since the built-in presets hide Task). On refresh, it runs one link query for the project's open dependency links, using only link types listed as dependencies in the profile. Only links involving those hidden items lead to more loading.

- **How they affect cards**: a card waiting on an open task inside another card is no longer shown as ready, and two linked tasks in two cards link those two cards. As before, a link stops blocking once either linked item is done.
- **Where this applies**: **Waves**, **Roadmap**, **Attention** (including **Held up**), **Table**, critical path, the side panel, **Ready only**, planning conflicts, and the **Held up** widget, across the desktop app, the web extension, and `adomap-mcp`.
- **No extra cards or counts**: these items never become cards or rows and never change a count, points, a percentage, or a chart. They are named only where adomap says what a card waits on or blocks, such as `#12, still open in finished #8` or a side panel `through` line, and selecting the ID there opens the item in the side panel.
- **Parent must be in scope**: the item counts through its card, so its parent must be loaded. If the parent is outside the selected team, area path, WIQL filter, or project, or the item has no parent, the link does not hold the card back, the same as a link to a card outside the selection.
- **Query limit and fallback**: if the server refuses the query or it matches more than 20,000 links, a warning appears, everything else still loads, and a card waiting only on such an item can show as ready.
- **Sprint burndown**: the burndown is the only chart that judges links from history. Its split into ready, in progress, and "blocked or waiting", and its daily list of cards that became blocked or waiting, do not count links to items whose type is hidden in the profile. A story waiting only on such a task is therefore not in the burndown's "blocked or waiting" part, for past days or for today, while the other views show it as waiting. The burndown's totals and line are not affected.

## Target dates and dependency risk

Every open item gets one target. adomap always says where it comes from:

1. The **Target Date** field, when it is set.
2. Otherwise, the end of the item's own sprint, when that sprint has dates.
3. Otherwise, **Cannot assess**, with the reason: no sprint, a sprint without dates, or a sprint whose dates are not loaded. This never means the item is on time.

An open item is late once its target has passed. The rule is the same in every view.

- **Roadmap**: a filled mark is a target date, and a hollow mark is the end of the sprint. Done cards get no hollow mark. Late marks are orange. A mark with an arrow is a target after the last sprint with dates. It stands in the next column when that is a sprint without dates, such as **Later**, and otherwise on the right edge of the last sprint with dates. The legend explains it when one is drawn. The toolbar counts the open cards shown that **cannot be assessed**. The card tooltip gives the target and its source. With team lanes, only the count and the tooltip show, not the marks.
- **Side panel**: the **Target** line shows the date, the days late and the source.

**Dependency risk** compares the two items of an open link:

- An item is **needed by** the start of the sprint in which the waiting item is planned. When the waiting item has no sprint, the earliest sprint with open work inside it counts, and adomap names that work.
- When the target of the item it waits on is after that date, the link is a risk. The side panel shows both dates and the days between them, under **Waits on** and **Blocks**. For an item that is not a card at the chosen level, the panel lists the item's own open links. **Attention** shows it as a reason on the item that others wait on. It leaves out a link inside one sprint when the first item has no target date: the Roadmap already shows that as **Same sprint**.
- When neither the waiting item nor the open work inside it has a sprint with dates, there is **no date to compare**. The link is an order to keep, not a late dependency.
- A link to a task compares the dates of that task, not of its story. A link with a done item is not compared.

![Side panel with the target of a feature and the dates behind a link it waits on](images/panel.png)

A **planning conflict** and a dependency risk are two different checks. A planning conflict compares the sprints in which two cards sit on the Roadmap, including the items below them. A dependency risk compares the dates of the two linked items. One link can have both. The side panel then shows one warning, with the name of the planning conflict, and the dates below it.

With one team chosen, adomap also reads the dates of all other sprints of the project, so items and links in the sprints of other teams are judged as in **Whole project**. The other sprints get no column. If the server cannot give them, adomap shows a warning, everything else still loads, and items in those sprints say that the dates are not loaded. If the server refuses the sign-in, the refresh stops, with the same message as when it refuses it for the work items. A link without dates can still be a risk. Data saved by an older version has these dates after the next **Refresh**.

## Attention

This view answers: what needs action this week, and what is stuck?

- **Attention**: shows items that need action in a sortable table, one row per item, with an **Assignee** column. Select any column heading to sort by it, or **Default order** to reset. Five filters stay in sight (**All**, **Held up**, **Late**, **Stale**, and **What's next**); the others sit under **More filters**. Under 900 px, `#`, **Assignee**, and secondary columns drop, and their values move to the second line of the row.
  - **One team**: every filter lists only the items of the team picked in **Scope**. Pick **Whole project** in **Scope** to see all teams. When other teams are loaded with **Lanes** on **Roadmap** and **Scope** is a single team, a small note names that team under the filters in **Attention** and above **Status** in **Overview**. In **Attention**, **Waiting on it** can also count and name items of other loaded teams that wait for an item of this team.
  - **All**: lists each item once with its reasons (**Why it is here**): one main reason in bold, then others that fit, then `+N` (hover for the full list). Rows open sorted by **Waiting on it**, then days late, then days without a change (in-progress items only).
  - **Held up**: shows two lists, longest held first: blocked items (with their reason, age, and downstream impact) and open external dependencies. **Waiting on it** counts open items depending on the item; **Open below** counts open work underneath it.
  - **Needed by**: in **All**, a [dependency risk](#target-dates-and-dependency-risk) appears as a short reason such as **67 days late for #12** (hover for the full sentence with the needed-by date). The PDF report and the MCP tools keep the long reason with the needed-by date. A finished card is listed when an open task inside it is such a risk, because that task still holds somebody up. With several, the longest one shows.
  - **Late**: flags open items past their target date. Without a target date, an item is late once its sprint ends. An item with a later target date in an ended sprint is not late, but appears as **Left in Sprint 7** (with its sprint name). Open items with neither a target date nor a dated sprint are counted under the list as unknown. **Rollup** counts late items by the same rule.
  - **Stale and other checks**: **Stale** finds in-progress items unchanged for **7 d**, **14 d**, or **30 d**. **Missing estimate** skips external dependencies, and a card when work below it already has points. **Orphans** finds cards without a parent group, excluding removed cards. When **Rows** and **Cards** use the same level, it finds cards without any parent. There are no orphans when **Cards** is the top visible level. Other checks cover **Not started**, **Done late**, **Missing assignee**, **Parent and child disagree**, and **Blocked without a reason**.
  - **What's next and Nearly done**: these are ideas rather than problems, so they stay out of **All**. **What's next** lists ready cards not in a sprint. **Nearly done** lists open parent items above the lowest visible level that are at least 80% done after rounding.
  - **Snooze**: hides an item from the other filters **Until next sprint** (or **Until this sprint ends** if no later dated sprint exists), **Until it changes**, or **For 2 weeks**. Changes to items below it do not count as a change. Open **Snoozed** to see hidden items or choose **Bring back now**. Snoozes stay in this browser or app for this project only: colleagues do not see them, nothing is written to Azure DevOps, and **Overview** still counts snoozed items.
  - **Profile settings**: blocked checks need states marked **Blocked** (in **Profile**, table **States**) or the **Blocked flag (Yes/No)** field (under **Advanced**). Dependency checks need types marked **External** (table **Types**). The page tells you when a check cannot run.

![Attention view listing each item once with the reasons why it needs action](images/attention.png)

![Attention view with the Held up filter showing blocked items and open external dependencies](images/act.png)

## Table

This view answers: how do I sort, search, and look up every card in one list?

- **Table**: opens sorted by **State** (what is left first, done last). Sort by any column heading: ID, title, type, group, state, iteration, assignee, points, priority, wave, and **Waits on** (only what still holds the card back; an open item inside a finished card shows as `#12 in finished #8`). Click an ID to open the item in Azure DevOps.

![Table view listing work items with status, iteration, assignee, and dependencies](images/table.png)

## Export

- **CSV and clipboard**: in **Table** and in any **Sprint charts** **Show table** view, choose **Export CSV** (UTF-8 with byte order mark for Excel) or **Copy** (tab-separated for spreadsheets). The desktop app opens a Save dialog; the web extension downloads the file.
- **Snapshot JSON**: run `adomap-cli export --format json` to print the current project snapshot as JSON ([cli.md](cli.md#adomap-cli-export)).

![Export controls on the Table view](images/export.png)

### Report (PDF)

Use the report to show the project to people without adomap. It is a normal PDF file, with page numbers and text you can select. Select **Export report** in the header, then **Save PDF**. The desktop app opens a Save dialog; the web extension downloads the file. From a terminal, use [`adomap-mcp report`](mcp.md#report-pdf).

| Pages | Content |
|---|---|
| 1 | The same status rows and wording as **Overview**, the top 5 of **Needs attention**, **What changed**, the forecast and what it assumes, and when the data was fetched |
| Charts | Sprint burndown, full burndown and forecast, and velocity |
| Roadmap | The open cards, on landscape pages. A long or wide plan continues on the next page, with the titles and the sprints repeated |
| Open cards | A table of the open cards at the level chosen in **Cards** |

![Export report dialog with the paper size, Leave out people and a preview of page 1](images/report.png)

- **Paper**: A4 or Letter. The dialog shows page 1 before you save.
- **Leave out people**: leaves out assignees and external owners in the whole file. A name typed inside a title or a blocked reason stays.
- **Filters**: the Roadmap and the table follow **Status**, **Ready only**, **Priority** and the search. The figures and the charts do not. The table names the filters, but not the words of a search.
- **Sprint**: the figures and the burndown are about the current sprint, also when **Sprint** shows another one. The burndown follows your choice of working days, usual pace and scope. Bars per day are not in the report.
- **Forecast**: counted on [one level](#points-or-count), as in **Overview** and **Sprint**. When no item has points, **Sprint** forecasts the cards shown, so its dates can differ.
- **What changed**: only there when **Overview** can compare with your last reading.
- **Team lanes**: the report covers the main team only.
- **Letters**: Latin, Greek and Cyrillic. Other characters, such as emoji, are left blank. The dialog tells you which titles have them.
- **Length**: the dialog says how many cards the table lists. Above 500 cards the report gets long. A filter, or a higher level in **Cards**, makes it shorter.
- **Missing history**: when the history cannot be read, the report has no sprint pace, no burndown and no forecast. The dialog and page 1 say so.

The file holds no token and no server address. adomap does not send it anywhere: you save it and share it yourself.

## Dashboard widgets (web extension)

When using the web extension, you can add three read-only widgets to any Azure DevOps project dashboard: **Sprint burndown**, **Sprint summary**, and **Held up**. Dashboard widgets and MCP tools keep their own wording. When a sprint has no history yet, the burndown shows "No history for this sprint yet." See [extension/overview.md](../extension/overview.md#dashboard-widgets) for widget sizes and details.

![Dashboard widgets showing Sprint burndown, Sprint summary, and Held up](images/widgets.png)
