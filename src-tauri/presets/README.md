# Presets

Profiles for the standard Azure DevOps processes, compiled into the app. Detection falls back to the closest one only when the server gives nothing better.

They are data, in the same format as a saved profile (`domain/profile.rs`). Fix them here, not in code.

Checked against Azure DevOps Server 25H2 on 2026-12-07, with the system processes Agile, Scrum, CMMI and Basic (`_apis/work/processes`, their `workitemtypes?$expand=states` and `behaviors`, and the fields of each type). Verified: type names, colors, states with their categories and colors, the backlog levels and their order, and the field reference names for points (`StoryPoints`, `Size`, `Effort`), priority, rank, `ChangedDate`, `StateChangeDate`, `ClosedDate` and `TargetDate`. `tools/vm/check-server.sh` (section 4) compares the types and states with these files. Not verified: link type names (the server has them as reference names; the preset values follow the standard ones), and the `Priority` field of Scrum (the server has it, the preset leaves it empty).

State categories map as Proposed, InProgress, Resolved, Completed, Removed to `proposed`, `in_progress`, `resolved`, `completed`, `removed`. In Agile and CMMI, `Resolved` is in the InProgress category on most types, so it is `in_progress` there. Only Bug (Agile, CMMI) and Issue, Change Request and Risk and Review (CMMI) have `Resolved` in the Resolved category. CMMI Epic and Feature have no `Removed` state.

The task level holds Task. Bug is on no backlog level of the process: the team setting decides whether bugs sit with the requirements or with the tasks (the VM team had them with the tasks; the default for other teams was not checked). The presets therefore list Bug as a type, outside the levels, and hide it. Test Case, Test Plan, Test Suite, Issue (Agile, CMMI), Impediment (Scrum), and Change Request, Review and Risk (CMMI) are on no backlog level either. They are listed with their states and hidden, so the map is unchanged by default. Tasks are hidden too, because the map shows the levels above them. In Basic, Issue is the requirement level, so it is shown.

The optional date and rank fields (`changed_date`, `state_change_date`, `closed_date`, `target_date`, `backlog_rank`) are candidates: detection keeps one only if the server lists it. `blocked_reason`, `external_owner`, `blocked_states` and `dependency_types` stay empty in presets, because they are custom per server; the user sets them in the profile.
