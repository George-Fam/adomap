# Scenario spec

`scenario.json` is the one synthetic project that both the mock server (`tools/mock/`) and the VM seed script (`tools/vm/`) build from. If they read the same file, they cannot disagree. All names are invented.

It describes an inherited process ("Synthetic Agile", parent Agile) shaped like a customised real one: a custom portfolio level above Epic (`Initiative`), custom requirement-level types (`Spike`, `External Dependency`), and custom states (`Ready for Work`, `Blocked`, `Completed`).

## Format (version 1)

| Key | Meaning |
|---|---|
| `collection`, `project`, `team` | Names to serve or create. The team is the project's default team. |
| `process.types[]` | `name`, `referenceName`, `color` (hex, no `#`), `custom`, `states[]` with `name`, `category` (`Proposed`, `InProgress`, `Resolved`, `Completed`, `Removed`) and `color`. |
| `process.backlogs` | `portfolio[]` (highest rank first), `requirement`, `task`: each `name`, `rank`, `types[]`, `category` (category reference name). |
| `process.fields[]` | Fields served by `wit/fields`: `referenceName`, `name`, `type`. |
| `process.linkTypes[]` | Relation types: `referenceName`, `name`, `topology` (`tree`, `dependency`, `network`), `reverse`. |
| `iterations[]` | `path` (backslash-separated, project root first), `start`, `finish` (ISO 8601 or `null`). The project root iteration exists implicitly. |
| `items[]` | `key` (scenario-local), `type`, `title`, `state`, `parent` (a key or `null`), `iteration` (a path), `tags[]`, `points`, `priority`, `assignee` (display name or `null`). |
| `dependencies[]` | `predecessor` and `successor` keys. Stored on the server as `Dependency-Forward` on the predecessor. |

## Rules

- IDs are not in the file. The mock gives `items[i]` the ID `i + 1`. The seed script records the IDs the server assigns.
- Edge cases are deliberate. Keep them when editing:
  - `F7` skips a level (Feature under an Initiative).
  - `F8` and `S13` have no parent.
  - `E4` and `S12` are `Removed`.
  - `S11` has no points.
  - `Atlas\Later` has no dates.
  - Items at portfolio levels sit in the root iteration.
- Field values use the reference names in `process.fields`. The mock and the seed script map `points` to Story Points and `priority` to Priority.
- Change the format only through the `architect`, and bump `format`.
