//! Saving an export (CSV, profile JSON) where the user chooses, through the native "Save as"
//! dialog. The page gives a suggested name, a MIME type and the text; it never gives a path.
//! These rules are checked here before the dialog opens.

use crate::domain::error::{AppError, ErrorCode};

/// The largest text a save accepts, in bytes of UTF-8.
pub const MAX_BYTES: usize = 20 * 1024 * 1024;

/// The longest suggested file name, in bytes.
const MAX_NAME_BYTES: usize = 255;

/// A save the page asked for, checked: what the dialog offers and what is written.
#[derive(Debug, PartialEq)]
pub struct SaveRequest {
    /// The suggested file name: one component, no directory.
    pub name: String,
    /// The dialog's filter: its label and its extension.
    pub filter: (&'static str, &'static str),
}

/// The dialog filter of a MIME type the app exports. Any other type is refused.
fn filter_for(mime: &str) -> Option<(&'static str, &'static str)> {
    let essence = mime.split(';').next().unwrap_or("").trim();
    match essence.to_ascii_lowercase().as_str() {
        "text/csv" => Some(("CSV", "csv")),
        "application/json" => Some(("JSON", "json")),
        _ => None,
    }
}

/// Checks the page's arguments: a plain file name, a known MIME type, a text under the cap.
pub fn check(name: &str, mime: &str, text: &str) -> Result<SaveRequest, AppError> {
    let invalid = |m: &str| AppError::new(ErrorCode::InvalidInput, m);
    if text.len() > MAX_BYTES {
        return Err(invalid("The export is larger than 20 MB."));
    }
    let filter = filter_for(mime).ok_or_else(|| invalid("This file type cannot be saved."))?;
    let plain = !name.trim().is_empty()
        && name.len() <= MAX_NAME_BYTES
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|c| c == '/' || c == '\\' || c == ':' || c.is_control());
    if !plain {
        return Err(invalid("The suggested file name is not valid."));
    }
    Ok(SaveRequest {
        name: name.to_string(),
        filter,
    })
}

/// The name to show for a saved file: its last component, without the directory.
pub fn shown_name(path: &std::path::Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_csv_and_a_json() {
        let r = check(
            "demo-table-2026-12-20.csv",
            "text/csv;charset=utf-8",
            "a,b\n",
        )
        .unwrap();
        assert_eq!(r.name, "demo-table-2026-12-20.csv");
        assert_eq!(r.filter, ("CSV", "csv"));
        let r = check("adomap-profile.json", "application/json", "{}").unwrap();
        assert_eq!(r.filter, ("JSON", "json"));
    }

    #[test]
    fn caps_the_size() {
        let at_cap = "x".repeat(MAX_BYTES);
        assert!(check("a.csv", "text/csv", &at_cap).is_ok());
        let over = "x".repeat(MAX_BYTES + 1);
        let e = check("a.csv", "text/csv", &over).unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidInput);
    }

    #[test]
    fn refuses_other_types() {
        for mime in ["text/html", "application/octet-stream", ""] {
            assert!(check("a.csv", mime, "").is_err(), "{mime}");
        }
    }

    #[test]
    fn refuses_a_path_or_a_bad_name() {
        let long = "a".repeat(MAX_NAME_BYTES + 1);
        for name in [
            "",
            "  ",
            ".",
            "..",
            "../a.csv",
            "dir/a.csv",
            "/etc/a.csv",
            "dir\\a.csv",
            "C:a.csv",
            "a\n.csv",
            long.as_str(),
        ] {
            assert!(check(name, "text/csv", "").is_err(), "{name:?}");
        }
    }

    #[test]
    fn shows_the_file_name_only() {
        assert_eq!(
            shown_name(std::path::Path::new("/home/someone/out/t.csv")),
            "t.csv"
        );
    }
}
