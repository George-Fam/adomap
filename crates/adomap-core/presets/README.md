# Presets

Bundled profiles for the standard Azure DevOps processes (`agile.json`, `scrum.json`, `cmmi.json`, `basic.json`), compiled into the app in the same format as a saved profile (`domain/profile.rs`). Detection falls back to the closest preset only when the server provides nothing better. Fix process defaults here, not in code.

## Verification

Checked against Azure DevOps Server 25H2 (2026-12-07) using `_apis/work/processes`, `workitemtypes?$expand=states`, `behaviors`, and type fields (`tools/vm/check-server.sh` section 4 compares these files against the server):

- **Verified:** type names, colors, states (categories and colors), backlog levels/order, and field reference names (`StoryPoints`, `Size`, `Effort`, priority, rank, `ChangedDate`, `StateChangeDate`, `ClosedDate`, `TargetDate`).
- **Not verified yet:** `activated_date` (`Microsoft.VSTS.Common.ActivatedDate`), added in 0.5 to Agile and CMMI only. Whether Scrum and Basic types have it is to be checked with section 4; add it there if they do.

## Mapping rules

| Area | Rule |
|---|---|
| State categories | `Proposed`, `InProgress`, `Resolved`, `Completed`, `Removed` map to snake_case. In Agile and CMMI, `Resolved` is `in_progress` on most types (it is `resolved` only on Bug in Agile/CMMI, and on Issue, Change Request, Risk and Review in CMMI). CMMI Epic and Feature have no `Removed` state. |
| Hidden types | Tasks sit at the task level and are hidden by default. Non-backlog types (Bug, Test Case/Plan/Suite, Agile/CMMI Issue, Scrum Impediment, CMMI Change Request/Review/Risk) are listed with their states and hidden; in Basic, Issue is the requirement level and is shown. |
| Optional fields | Date and rank fields (`changed_date`, `state_change_date`, `activated_date`, `closed_date`, `target_date`, `backlog_rank`) are candidates kept during detection only if the server lists them. |
| Blocked flag | `blocked_flag` is the stock Yes/No field `Microsoft.VSTS.CMMI.Blocked`, set in CMMI (Bug, Change Request, Requirement, Risk, Task) and Scrum (Task) per Microsoft's field reference ("Fields used to plan and prioritize work"); Agile and Basic do not have it. Detection keeps it only if the server lists it and a type of the levels uses it. Not verified on a server yet. |
| Custom fields | `blocked_reason`, `external_owner`, `blocked_states` and `dependency_types` stay empty in presets and are configured per server in the profile editor. |
