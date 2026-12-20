# Scenario spec

`scenario.json` is the one synthetic project that both the mock server (`tools/mock/`) and the VM seed script (`tools/vm/`) build from. If they read the same file, they cannot disagree. All names are invented.

It describes an inherited process ("Synthetic Agile", parent Agile) shaped like a customised real one: a custom portfolio level above Epic (`Initiative`), custom requirement-level types (`Spike`, `External Dependency`), and custom states (`Ready for Work`, `Blocked`, `Completed`).

## Format (version 1)

The optional item keys (`blockedReason` to `rank`, `area`, `activatedDate`, `blocked`), the optional backlog `default`, `process.fields[].types`, and `otherProjects`, `otherProcesses`, `process.id`, `areas`, `teams`, `teams[].workingDays`, `teams[].daysOff`, `revisions` and `dependencies[].added` were added without a format bump: they are optional, and readers that do not know them ignore them.

| Key | Meaning |
|---|---|
| `collection`, `project`, `team` | Names to serve or create. The team is the project's default team. |
| `otherProjects[]` | More projects of the collection, without work items, for the project list: `name`, `team` (its default team), `process` (`process.name` or a name in `otherProcesses`), optional `otherTeams[]` (more team names). |
| `otherProcesses[]` | Processes of `otherProjects` besides `process`: `name`, `parent` (system process), `id` (template type id the mock serves). |
| `process.name`, `process.parent`, `process.id` | The project's inherited process, its system parent, and the template type id the mock serves. On the VM the server assigns the ids. |
| `process.types[]` | `name`, `referenceName` (a custom type's is `<process name>.<type name>` without spaces, as the server makes it), `color` (hex, no `#`), `custom`, `states[]` with `name`, `category` (`Proposed`, `InProgress`, `Resolved`, `Completed`, `Removed`) and `color`. |
| `process.backlogs` | `portfolio[]` (highest rank first), `requirement`, `task`: each `name`, `rank`, `types[]` (in the order the server lists them), `category` (category reference name; a custom level's is `Custom.<guid>` on the server), optional `default` (the default type; absent: the first of `types`). |
| `process.fields[]` | Fields served by `wit/fields`: `referenceName`, `name`, `type`. Optional `types[]`: the type names that have the field (absent: every type). |
| `process.linkTypes[]` | Relation types: `referenceName`, `name`, `topology` (`tree`, `dependency`, `network`), `reverse`. All the work item link types the server lists; the items use only Hierarchy and Dependency. |
| `iterations[]` | `path` (backslash-separated, project root first), `start`, `finish` (ISO 8601 or `null`). The project root iteration exists implicitly. |
| `areas[]` | Area paths below the project root (backslash-separated, project root first), parents before children. The project root area exists implicitly. |
| `teams[]` | Team settings of the project's teams, the default team (`team`) first: `name`, `iterations[]` (the sprints the team selected, as iteration paths, in the order the server lists them), `areas[]` (the team's area paths: `path`, `includeChildren`). Optional: `workingDays[]` (day names as team settings give them, `monday` to `sunday`; absent: none served, so the app has no calendar), `daysOff[]` (team days off: `iteration` (a path of the team's `iterations`), `start`, `end` (`YYYY-MM-DD`, both included)). Teams other than `team` are created. Without `teams`, the default team has every iteration and the project root area with its children. |
| `items[]` | `key` (scenario-local), `type`, `title`, `state`, `parent` (a key or `null`), `iteration` (a path), `tags[]`, `points`, `priority`, `assignee` (display name or `null`). Optional: `area` (an area path; absent: the project root). Optional, absent for none: `blockedReason` (text), `blocked` (`Yes` or `No`, the text of the stock Yes/No Blocked field), `externalOwner` (text), `changedDate`, `stateChangeDate`, `activatedDate`, `closedDate`, `targetDate` (ISO 8601), `rank` (number). The values are the item's now (the last revision's). |
| `dependencies[]` | `predecessor` and `successor` keys. Stored on the server as `Dependency-Forward` on the predecessor. Optional `added` (ISO 8601): when the link was made; absent: since both items exist. |
| `revisions[]` | The edit history, one entry per revision, in date order (then by item): `item` (a key), `date` (ISO 8601), and the values that revision set, among `state`, `points`, `iteration`, `parent`, `blockedReason`, `blocked` and `assignee` (`null` clears a value). See "History" below. |

## History

`revisions` lets a server answer as of a past instant (WIQL `ASOF`, `workitemsbatch` `asOf`), for the pace charts. The values of an item at instant `t`:

- Before its first revision (its creation), the item does not exist: an `ASOF` query does not match it and `asOf` omits it.
- Otherwise: its first revision's values, then each later revision up to `t` applied in order. A key a later revision sets is named in the first revision too (with its initial value); a key no revision names keeps the item's value throughout.
- Dates follow the revisions: `System.ChangedDate` is the last revision's date up to `t` (the item's `changedDate` may be later: edits the charts do not read); `stateChangeDate` the last revision up to `t` that changed `state`; `activatedDate` the first move into an `InProgress` or `Resolved` category state; `closedDate` the last move into a `Completed` one, empty while the item is not completed at `t`.
- A dependency link exists from its `added` date, or as soon as both items exist.
- Applying every revision gives the item's values in `items` (same `state`, `points`, `iteration`, `parent`, `blockedReason`, `blocked`, `assignee`, and `stateChangeDate`). Keep them in step when editing.

The mock shifts revision and `added` dates with the other dates. The VM seed creates items as they are now: a real server stamps revisions with the time they are made, so the VM has no past revisions unless the seed replays them over days.

What the history holds (Sprint 8 is current: it holds the newest change, `S33` on 04-20):

- Sprints 1 to 7 are finished, with these points closed inside the sprint: 4, 2, 5, 10, 11, 8, 12 (velocity and forecast).
- Sprint 8, day by day: `S31` done on day 3; `S32` re-estimated 3 to 5 on day 2; `S33` blocked on day 2 by the new external dependency `S34` (state `Blocked` and an open predecessor), unblocked when `S34` closed on day 4, done on 04-20; `S36` created on day 3 (added mid-sprint); `S37` moved in from `Atlas\Later` on day 4; `S41` moved out to `Atlas\Later` on day 2; `S35` and `S39` ready, `S40` new.
- Critical path: `S38` (in progress) -> `S39` -> `S40`, all open in Sprint 8.
- Other changes: `S25` created mid-sprint in Sprint 5; `S26` re-estimated 8 to 5 in Sprint 6; `S28` moved from Sprint 6 to Sprint 7 at the end of Sprint 6 (carried over), done in Sprint 7.
- Cycle time: every item that went through an in-progress state has an `activatedDate`; 26 items have both an activated and a closed date (24 of `Atlas Team`'s sprints, plus `S42` and `S44` of `Atlas Platform`).

## Rules

- IDs are not in the file. The mock gives `items[i]` the ID `i + 1`. The seed script records the IDs the server assigns.
- Edge cases are deliberate. Keep them when editing:
  - `F7` skips a level (Feature under an Initiative).
  - `F8` and `S13` have no parent.
  - `E4` and `S12` are `Removed`.
  - `S11` has no points.
  - `Atlas\Later` has no dates.
  - `Atlas` and `Borealis` share `Synthetic Agile`; `Cygnus` is on `Synthetic Basic`. `Borealis` has a second, non-default team.
  - Items at portfolio levels sit in the root iteration.
  - `Atlas Data` is a second team of `Atlas`: sprints `Sprint 3` and `Sprint 4` only, and areas `Atlas\Data\Warehouse` with its children plus `Atlas\Reporting` without them. So `I2` (in `Atlas\Reporting`) is in it, `F7` (in `Atlas\Reporting\Dashboards`) is not, `E3` (in `Atlas\Data`) is only a parent of its items (fetched as context), and `S14` (in `Sprint 2`) is outside its sprints. `Atlas Team`, the default team, covers every item and the sprints `Sprint 1` to `Sprint 8` and `Atlas\Later` (not `Atlas Platform`'s). An empty team in the app is the whole project, so the teams are tested by name.
  - `Atlas Platform` is a third team (#153, team lanes) on its own three-week sprints, a week out of step with the two-week ones: `Atlas\Platform 1` to `Atlas\Platform 6`, area `Atlas\Platform` with its children. Its items are `F11` (under `E1`, a parent outside its area) and `S42` to `S45`; it works Monday to Friday and has no team days off. Its dependencies cross teams: `S42` (Platform 2) before `F6` (`Atlas Data`, `Sprint 4`, which starts before Platform 2 ends: planned out of order), `S44` (Platform 4) before `S39` (in order), and `S43` (Platform 5, open) before `S37` (`Sprint 8`, which starts before Platform 5 ends). With `Atlas Data` and `Atlas Platform` selected, `S43 -> S37` and `S44 -> S39` lead to an unselected team (outside dependencies).
  - `Atlas Team` works Monday to Friday and has one team day off, Friday 17 April in `Sprint 8` (one revision falls on it, so work on a day off shows in the burndown). `Atlas Data` has no `workingDays`: the app shows it without a calendar (every day counts). The mock serves both; the VM seed sets neither yet (a new server team keeps its own default working days).
  - `F4`, `S7`, `S8` and `S15` are `Blocked`, with a `blockedReason` and `blocked` set to `Yes` since they were blocked. `S33` and `S34` had `blocked` set to `Yes` while blocked in Sprint 8, then `No`.
  - `S7` (open), `S16` (completed) and `S17` (open) are External Dependencies with an `externalOwner` and a parent.
  - `S2` and `S14` were completed after their sprint ended (carry-over); the other completed items close inside their sprint.
  - Sprints 5 to 8 and their items (`F9`, `F10`, `S20` to `S41`) carry the history above; `S41` sits in `Atlas\Later` now.
  - `S3`, `S9` and `T2` are in progress with a `changedDate` weeks older than the newest one in the file (stale: the mock shifts the dates so that the newest change is recent, see below).
  - `F2` (still `Active`) and `S7` (open) have a `targetDate` in the past (late). The other open targets are in 2030, so they stay in the future for years.
  - The file's dates are fixed, but the mock shifts every date it serves (item dates, sprint start and finish) by one whole number of days at startup, so that the newest `changedDate` falls within the last 24 hours: the stale items stay stale relative to the data, and the sprint that holds that date is current. `adomap-mock --fixed-dates` (or `Options::fixed_dates`, the library default) serves the dates as written. The VM seed does not shift them. Team days off move with them; working days of the week do not, so a shifted sprint may start on another weekday. Write the dates in UTC (ending in `Z`): the shift reads them as UTC.
- Field values use the reference names in `process.fields`. `activatedDate` maps to `Microsoft.VSTS.Common.ActivatedDate`. The mock and the seed script map `points` to Story Points, `priority` to Priority, `blockedReason` to `Custom.BlockingReason`, `blocked` to `Microsoft.VSTS.CMMI.Blocked` (the stock Blocked field of the CMMI and Scrum processes; an Agile process has it on no type, so the seed adds the existing field to the types its `types` names), `externalOwner` to `Custom.ExternalOwner`, `changedDate` to `System.ChangedDate`, `stateChangeDate` to `Microsoft.VSTS.Common.StateChangeDate`, `closedDate` to `Microsoft.VSTS.Common.ClosedDate`, `targetDate` to `Microsoft.VSTS.Scheduling.TargetDate` and `rank` to `Microsoft.VSTS.Common.StackRank` (the backlog order field the mock reports).
- Blocked states and dependency types are not detected by the app: to see them in the app, tick `Blocked` and `External Dependency` and set the two custom field names in the profile editor. The Blocked field is detected as the profile's blocked flag (the server lists it and level types use it).
- Change the format only through the `architect`, and bump `format`.
