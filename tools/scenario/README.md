# Scenario spec

`scenario.json` is the synthetic Azure DevOps dataset shared by the mock server (`tools/mock/`) and the VM seed scripts (`tools/vm/Seed-Scenario.ps1`, `tools/vm/seed-history.sh`). All names are invented.

## What it contains

Read `scenario.json` directly for the exact items, teams, iterations, and fields. At a glance it defines:

- Project `Atlas` on inherited process `Synthetic Agile` (parent `Agile`), with custom level `Initiative`, custom types `Spike` and `External Dependency`, and custom states `Ready for Work`, `Blocked`, and `Completed`.
- Extra projects `Borealis` (`Synthetic Agile`, with a second team `Borealis Platform`) and `Cygnus` (`Synthetic Basic`) for project-list and multi-team testing.
- Three teams in `Atlas`: `Atlas Team` (default, 2-week sprints `Sprint 1`–`Sprint 8` + `Atlas\Later`, Mon–Fri, 1 day off in Sprint 8), `Atlas Data` (`Sprint 3`–`Sprint 4`, subset of areas, no `workingDays`), and `Atlas Platform` (3-week sprints `Platform 1`–`Platform 6`, Mon–Fri, cross-team dependencies).
- Optional `hiddenStates` on a type: inherited states that the process hides. Only the mock reads them (projects leave them out, the process lists them twice).
- Optional `hiddenForNewTeam` on a backlog: a new team hides this level. Only the mock reads it, with `--new-team`; the VM seed shows all levels.
- `revisions[]` for `ASOF`/`asOf` history across Sprints 1–8 (`Sprint 8` holds the newest change).

## Date anchoring

- Write all dates in `scenario.json` in UTC (`Z`).
- **`tools/mock`:** shifts every date (items, sprints, revisions, `dependencies[].added`, team `daysOff`) by a whole number of days at startup so the newest `changedDate` falls within the last 24 hours (`Sprint 8` is current and stale items stay stale). Pass `--fixed-dates` (or `Options::fixed_dates`, the library default) to serve dates as written.
- **Weekdays:** `workingDays` do not shift, so a shifted sprint can start on a different weekday.
- **Target dates:** they shift with everything else, so keep them close to Sprint 8. The open ones then stay in the near future, in any year. Without the shift (`--fixed-dates`, `Seed-Scenario.ps1`), they lie in the past, like all sprints.
- **VM seed:** `Seed-Scenario.ps1` does not shift dates. `seed-history.sh` shifts dates the same way as the mock.

## Editing safely

- **No IDs in the file:** the mock assigns `items[i]` ID `i + 1`; the VM seed records server-assigned IDs in `key-id-map.json`.
- **Keep `items[]` and `revisions[]` in step:** applying all revisions in date order must produce each item's current `state`, `points`, `remainingWork`, `iteration`, `parent`, `blockedReason`, `blocked`, `assignee`, and `stateChangeDate`. Any field changed by a later revision must be set in that item's first revision.
- **Field mappings** (used by mock and VM seed): `points` -> Story Points, `remainingWork` -> `Microsoft.VSTS.Scheduling.RemainingWork` (Task and Bug), `priority` -> Priority, `blockedReason` -> `Custom.BlockingReason`, `blocked` -> `Microsoft.VSTS.CMMI.Blocked`, `externalOwner` -> `Custom.ExternalOwner`, `activatedDate` -> `Microsoft.VSTS.Common.ActivatedDate`, `changedDate` -> `System.ChangedDate`, `stateChangeDate` -> `Microsoft.VSTS.Common.StateChangeDate`, `closedDate` -> `Microsoft.VSTS.Common.ClosedDate`, `targetDate` -> `Microsoft.VSTS.Scheduling.TargetDate`, `rank` -> `Microsoft.VSTS.Common.StackRank`.
- **Discovery note:** blocked states and external dependency types are not auto-detected (configure them in the profile editor); `Microsoft.VSTS.CMMI.Blocked` is detected.
- **Schema changes:** change the format only through `architect` and bump `format`. Optional keys added in format 1 must stay optional for older readers.

## Edge cases to preserve

Keep these deliberate cases when adding items or teams:

- **Hierarchy and states:** `F7` skips a level (Feature under Initiative); `F8` and `S13` have no parent; `E4` and `S12` are `Removed`; `S11` has no points; portfolio items sit in the root iteration; `Atlas\Later` has no dates.
- **Teams and calendar:** `Atlas Data` includes `Atlas\Reporting` without children (`I2` in, `F7` out), has `E3` only as an outside parent, `S14` outside its sprints, and no `workingDays`. `Atlas Platform` has outside parent `E1` and cross-team dependencies (`S42 -> F6` out of order, `S44 -> S39` in order, `S43 -> S37` open and out of order). `Atlas Team` has one day off (Apr 17 in Sprint 8) with a revision on it.
- **Blockers and flags:** `F4`, `S7`, `S8`, `S15` are `Blocked` with `blockedReason` and `blocked: "Yes"`; `S33`/`S34` were blocked mid-sprint then unblocked; `S7`, `S16`, `S17` are External Dependencies with `externalOwner`.
- **Dates and history:** `S2` and `S14` closed after their sprint ended (carry-over); `S3`, `S9`, `T2` are stale; `F2` and `S7` have past `targetDate`, all other open targets lie 4 days to 10 weeks after the newest `changedDate` (`F5`, `F12` and `S17` on the last day of Sprint 8), and no child has a later target than its parent; `F5`, `F3` and `S17` have a target after the date the item waiting on them is planned for, so they show as **Needed by**; Sprint 8 covers mid-sprint add (`S36`), move in (`S37`), move out (`S41`), re-estimate (`S32`), and open critical path (`S38 -> S39 -> S40`).
- **Tasks and Remaining Work (Sprint 8):** `T3`-`T15` sit under `S31`, `S32`, `S33`, `S36`, `S37`, `S38`, `S41` with `remainingWork` revised day by day, for comparison with the server's Sprint Burndown widget. They follow their story: `T7` added with the `S32` re-estimate, `T10` with `S36`, `T11` moved in with `S37`, `T15` moved out with `S41`. `T14` is `Removed` with work left; `T6` changes on the day off. Closed tasks have `remainingWork: 0`. Tasks have no points.
- **Nearly done (appended last):** `E5` (86% done by points) with features `F12` (90%), `F13` (88%), and `F14` (82%) and stories `S46`–`S57` in `Atlas\Platform` (`Atlas Platform` sprints). They exist so the Attention **Nearly done** filter (80% or more) has rows. Keep them at the end of `items[]` so earlier mock item IDs stay the same.
