# Scenario spec

`scenario.json` is the one synthetic project that both the mock server (`tools/mock/`) and the VM seed script (`tools/vm/`) build from. If they read the same file, they cannot disagree. All names are invented.

It describes an inherited process ("Synthetic Agile", parent Agile) shaped like a customised real one: a custom portfolio level above Epic (`Initiative`), custom requirement-level types (`Spike`, `External Dependency`), and custom states (`Ready for Work`, `Blocked`, `Completed`).

## Format (version 1)

The optional item keys (`blockedReason` to `rank`, `area`), the optional backlog `default`, and `otherProjects`, `otherProcesses`, `process.id`, `areas` and `teams` were added without a format bump: they are optional, and readers that do not know them ignore them.

| Key | Meaning |
|---|---|
| `collection`, `project`, `team` | Names to serve or create. The team is the project's default team. |
| `otherProjects[]` | More projects of the collection, without work items, for the project list: `name`, `team` (its default team), `process` (`process.name` or a name in `otherProcesses`), optional `otherTeams[]` (more team names). |
| `otherProcesses[]` | Processes of `otherProjects` besides `process`: `name`, `parent` (system process), `id` (template type id the mock serves). |
| `process.name`, `process.parent`, `process.id` | The project's inherited process, its system parent, and the template type id the mock serves. On the VM the server assigns the ids. |
| `process.types[]` | `name`, `referenceName` (a custom type's is `<process name>.<type name>` without spaces, as the server makes it), `color` (hex, no `#`), `custom`, `states[]` with `name`, `category` (`Proposed`, `InProgress`, `Resolved`, `Completed`, `Removed`) and `color`. |
| `process.backlogs` | `portfolio[]` (highest rank first), `requirement`, `task`: each `name`, `rank`, `types[]` (in the order the server lists them), `category` (category reference name; a custom level's is `Custom.<guid>` on the server), optional `default` (the default type; absent: the first of `types`). |
| `process.fields[]` | Fields served by `wit/fields`: `referenceName`, `name`, `type`. |
| `process.linkTypes[]` | Relation types: `referenceName`, `name`, `topology` (`tree`, `dependency`, `network`), `reverse`. All the work item link types the server lists; the items use only Hierarchy and Dependency. |
| `iterations[]` | `path` (backslash-separated, project root first), `start`, `finish` (ISO 8601 or `null`). The project root iteration exists implicitly. |
| `areas[]` | Area paths below the project root (backslash-separated, project root first), parents before children. The project root area exists implicitly. |
| `teams[]` | Team settings of the project's teams, the default team (`team`) first: `name`, `iterations[]` (the sprints the team selected, as iteration paths, in the order the server lists them), `areas[]` (the team's area paths: `path`, `includeChildren`). Teams other than `team` are created. Without `teams`, the default team has every iteration and the project root area with its children. |
| `items[]` | `key` (scenario-local), `type`, `title`, `state`, `parent` (a key or `null`), `iteration` (a path), `tags[]`, `points`, `priority`, `assignee` (display name or `null`). Optional: `area` (an area path; absent: the project root). Optional, absent for none: `blockedReason` (text), `externalOwner` (text), `changedDate`, `stateChangeDate`, `closedDate`, `targetDate` (ISO 8601), `rank` (number). |
| `dependencies[]` | `predecessor` and `successor` keys. Stored on the server as `Dependency-Forward` on the predecessor. |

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
  - `Atlas Data` is a second team of `Atlas`: sprints `Sprint 3` and `Sprint 4` only, and areas `Atlas\Data\Warehouse` with its children plus `Atlas\Reporting` without them. So `I2` (in `Atlas\Reporting`) is in it, `F7` (in `Atlas\Reporting\Dashboards`) is not, `E3` (in `Atlas\Data`) is only a parent of its items (fetched as context), and `S14` (in `Sprint 2`) is outside its sprints. `Atlas Team`, the default team, covers every item and sprint. An empty team in the app is the whole project, so both teams are tested by name.
  - `F4`, `S7`, `S8` and `S15` are `Blocked`, with a `blockedReason`.
  - `S7` (open), `S16` (completed) and `S17` (open) are External Dependencies with an `externalOwner` and a parent.
  - `S2` and `S14` were completed after their sprint ended (carry-over); the other completed items close inside their sprint.
  - `S3`, `S9` and `T2` are in progress with a `changedDate` weeks older than the newest one in the file (stale: the mock shifts the dates so that the newest change is recent, see below).
  - `F2` (still `Active`) and `S7` (open) have a `targetDate` in the past (late). The other open targets are in 2030, so they stay in the future for years.
  - The file's dates are fixed, but the mock shifts every date it serves (item dates, sprint start and finish) by one whole number of days at startup, so that the newest `changedDate` falls within the last 24 hours: the stale items stay stale relative to the data, and the sprint that holds that date is current. `adomap-mock --fixed-dates` (or `Options::fixed_dates`, the library default) serves the dates as written. The VM seed does not shift them. Write the dates in UTC (ending in `Z`): the shift reads them as UTC.
- Field values use the reference names in `process.fields`. The mock and the seed script map `points` to Story Points, `priority` to Priority, `blockedReason` to `Custom.BlockingReason`, `externalOwner` to `Custom.ExternalOwner`, `changedDate` to `System.ChangedDate`, `stateChangeDate` to `Microsoft.VSTS.Common.StateChangeDate`, `closedDate` to `Microsoft.VSTS.Common.ClosedDate`, `targetDate` to `Microsoft.VSTS.Scheduling.TargetDate` and `rank` to `Microsoft.VSTS.Common.StackRank` (the backlog order field the mock reports).
- Blocked states and dependency types are not detected by the app: to see them in the app, tick `Blocked` and `External Dependency` and set the two custom field names in the profile editor.
- Change the format only through the `architect`, and bump `format`.
