# 0006: Forecasts per team

Status: Accepted
Date: 2026-12-21

## Context

Projects in Azure DevOps often contain multiple teams with different sprint calendars, sizes, and velocities. Combining their items under one project-wide sprint cadence or velocity gives misleading dates. Some teams also estimate work at a level below the cards shown on the board.

## Decision

Whole-project fetches collect each team's sprints and member items (`Snapshot::forecast_teams`). Each team is forecast from its own sprints, members, and past velocities, with a deterministic Monte Carlo seed derived from its name (`teamSeed` in `src/domain/pace/forecast.ts`). Whole-project forecasts combine the per-team runs on a shared date axis so a run finishes when its last team finishes.

Whole-project Map and plain Roadmap columns use the default team's sprints (`defaultTeamAxis` in `src/domain/teamAxis.ts`), placing other teams' items by sprint date overlap, and fall back to project iterations when the default team has no dated sprints. When the card level has no story points, pace charts and forecasts count the nearest pointed level below the cards (`pointedBelow` in `src/domain/pace/points.ts`).

When history is thin (fewer than 3 finished sprints with dates, or no work completed in them), a single team or whole-backlog forecast shows a note instead of a forecast; in a whole-project forecast, a non-default team with thin history is counted at the default team's pace and listed in a note.

Each team uses points or count under the [team unit rule](../views.md#points-or-count). Automatic choices are derived from fetched data; only manual choices are saved. Each team is simulated in its own unit before runs are combined by date. Points and items are never added. The project chart uses count when teams differ, excluding teams with too few finished cards from that choice.

## Alternatives considered

- One project-wide pace and sprint cadence: gives wrong dates when teams run on different schedules or velocities.
- Refusing to forecast any team with thin history in a whole-project forecast: hides open work instead of falling back to the default team's pace with a clear note.

## Consequences

- Good: a team's forecast matches between its own scope and the whole project, and teams with different cadences are modeled accurately.
- Bad: whole-project refreshes make extra read requests per team, and teams with thin history rely on the default team's pace.
