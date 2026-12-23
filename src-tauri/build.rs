const COMMANDS: &[&str] = &[
    "get_state",
    "refresh",
    "history",
    "save_settings",
    "learn_project",
    "detect_profile",
    "save_profile",
    "delete_profile",
    "list_presets",
    "list_projects",
    "list_teams",
    "clear_token",
    "entra_sign_in",
    "open_item",
    "reveal_trace",
    "save_text_file",
    "read_mark",
    "save_mark",
    "save_pdf_file",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("tauri build");
}
