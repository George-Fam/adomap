# Presets

Profiles for the standard Azure DevOps processes, compiled into the app. Detection falls back to the closest one only when the server gives nothing better.

They are data, in the same format as a saved profile (`domain/profile.rs`). Type names, states, categories and field reference names were written from memory. They are NOT verified against a running Azure DevOps Server 25H2. Check them on the VM and fix them here, not in code.

Tasks and bugs are hidden by default, because the map shows the levels above them.

The optional date and rank fields (`changed_date`, `state_change_date`, `closed_date`, `target_date`, `backlog_rank`) are candidates: detection keeps one only if the server lists it. `blocked_reason`, `external_owner`, `blocked_states` and `dependency_types` stay empty in presets, because they are custom per server; the user sets them in the profile.
