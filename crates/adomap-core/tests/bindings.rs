//! The page's TypeScript types are generated from the Rust types (ts-rs) and kept in `src/api/generated/`.
//! This test regenerates into a temp dir and compares: it fails if the committed files drifted.
//! To update them: `UPDATE_BINDINGS=1 cargo test -p adomap-core --test bindings` (or `npm run bindings`).
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use adomap_core::domain::dto::{
    AppSnapshot, ProfileFill, ProjectInfo, Refreshed, SettingsForm, TeamInfo,
};
use adomap_core::domain::error::AppError;
use adomap_core::domain::history::{HistoryRequest, HistoryResult};
use adomap_core::domain::profile::{Detection, Profile};
use ts_rs::{Config, TS};

fn generate_into(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    let cfg = Config::from_env().with_out_dir(dir);
    AppSnapshot::export_all(&cfg).unwrap();
    Refreshed::export_all(&cfg).unwrap();
    ProfileFill::export_all(&cfg).unwrap();
    SettingsForm::export_all(&cfg).unwrap();
    ProjectInfo::export_all(&cfg).unwrap();
    TeamInfo::export_all(&cfg).unwrap();
    AppError::export_all(&cfg).unwrap();
    Profile::export_all(&cfg).unwrap();
    Detection::export_all(&cfg).unwrap();
    HistoryRequest::export_all(&cfg).unwrap();
    HistoryResult::export_all(&cfg).unwrap();
}

fn read_all(dir: &Path) -> BTreeMap<String, String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return BTreeMap::new();
    };
    entries
        .flatten()
        .map(|e| {
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read_to_string(e.path()).unwrap().replace("\r\n", "\n"),
            )
        })
        .collect()
}

#[test]
fn generated_typescript_is_up_to_date() {
    let committed = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/api/generated");
    if std::env::var_os("UPDATE_BINDINGS").is_some() {
        let _ = fs::remove_dir_all(&committed);
        generate_into(&committed);
        return;
    }
    let fresh = tempfile::tempdir().unwrap();
    generate_into(fresh.path());
    let (want, have) = (read_all(fresh.path()), read_all(&committed));
    assert_eq!(
        have, want,
        "src/api/generated is stale: run `UPDATE_BINDINGS=1 cargo test -p adomap-core --test bindings`, or `npm run bindings`"
    );
}
