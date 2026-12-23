# 0006: Forecasts per team

Status: Accepted
Date: 2026-12-21

## Context

Projects in Azure DevOps often contain multiple teams with different sprint calendars, sizes, and velocities. Combining their items under one project-wide sprint cadence or velocity gives misleading dates. Some teams also estimate work at a level below the cards shown on the board.

## Decision

Whole-project fetches collect each team's sprints and member items (`Snapshot::forecast_teams`). Each team is forecast from its own sprints, members, and past velocities, with a deterministic Monte Carlo seed derived from its name (`teamSeed` in `src/domain/pace/forecast.ts`). Whole-project forecasts combine the per-team runs on a shared date axis so a run finishes when its last team finishes.

Whole-project Map and plain Roadmap columns use the default team's sprints (`defaultTeamAxis` in `src/domain/teamAxis.ts`), placing other teams' items by sprint date overlap, and fall back to project iterations when the default team has no dated sprints. Only one level counts: the visible level where most items have points, whatever level the cards are (`countedLevel` in `src/domain/pace/points.ts`). The unit rule, the pace charts, the forecasts, Rollup, the widgets, the report and the MCP tools all use it and name it when the cards are of another level. Critical path and cycle time stay with the cards, because links and state changes belong to them.

In a whole project, an item belongs to the team whose sprint it is in, because only that team's velocity can count it (`ownerOf` in `src/domain/pace/teamPace.ts`). When teams share the sprint, the area decides, then the default team if it has the sprint, then the first of these teams in the order of the server. Without a dated sprint, the item belongs to the only team whose area holds it, or else to the default team.

When history is thin (fewer than 3 finished sprints with dates, or no work completed in them), a single team or whole-backlog forecast shows a note instead of a forecast; in a whole-project forecast, a non-default team with thin history is counted at the default team's pace and listed in a note. When that pace is in points, a borrowed item without points counts as an average finished item of the default team (`queueOf` in `src/domain/pace/teamUnit.ts`). Rollup estimates each group from the work finished in that group, so there the default team can be without a pace: then the team that finished the most in the group lends its own (`teamsForecast` in `src/views/rollup/model.ts`).

Each team uses points or count under the [team unit rule](../views.md#points-or-count). Automatic choices are derived from fetched data; only manual choices are saved. Each team is simulated in its own unit before runs are combined by date. Points and items are never added. The project chart uses count when teams differ, excluding teams with too few finished cards from that choice. External dependencies are left out of the choice and are never named as missing an estimate: another party does that work.

## Alternatives considered

- One project-wide pace and sprint cadence: gives wrong dates when teams run on different schedules or velocities.
- Giving work in an area that two teams share to the default team: its sprints do not hold that work, so no velocity counted it.
- Counting the nearest level below the cards that has any points (the first version): one feature with a point hid the points of all stories, and two levels gave different dates for the same work.
- Adding the points of all levels: a feature's estimate and those of its stories describe the same work twice.
- Measuring all work at a pace in items as soon as one borrowed item has no points (the first version): one item without an estimate threw away all estimates of the default team and moved the date by weeks.
- Refusing to forecast any team with thin history in a whole-project forecast: hides open work instead of falling back to the default team's pace with a clear note.

## Consequences

- Good: a team's forecast matches between its own scope and the whole project when its work is in its own sprints, and teams with different cadences are modeled accurately.
- Bad: points on any other level are ignored. A project that estimates half its work on features and half on stories sees only one half.
- Bad: whole-project refreshes make extra read requests per team, and teams with thin history rely on the default team's pace.
