//! Checks a PDF the page made before the native save dialog opens. The bytes are the request's raw body, the suggested
//! name is in a header; the page never supplies a path.

use tauri::http::HeaderMap;
use tauri::ipc::InvokeBody;

use crate::domain::error::{AppError, ErrorCode};
use crate::text_file::{is_plain_name, MAX_BYTES};

pub const NAME_HEADER: &str = "x-adomap-file-name";
pub const FILTER: (&str, &str) = ("PDF", "pdf");

const START: &[u8] = b"%PDF-";

#[derive(Debug, PartialEq)]
pub struct PdfRequest<'a> {
    pub name: &'a str,
    pub bytes: &'a [u8],
}

pub fn check<'a>(headers: &'a HeaderMap, body: &'a InvokeBody) -> Result<PdfRequest<'a>, AppError> {
    let invalid = |m: &str| AppError::new(ErrorCode::InvalidInput, m);
    let InvokeBody::Raw(bytes) = body else {
        return Err(invalid("The PDF did not arrive as a file."));
    };
    if bytes.len() > MAX_BYTES {
        return Err(invalid("The PDF is larger than 20 MB."));
    }
    if !bytes.starts_with(START) {
        return Err(invalid("This is not a PDF file."));
    }
    // `to_str` takes visible ASCII only, which is all the page's own file names have.
    let name = headers
        .get(NAME_HEADER)
        .and_then(|v| v.to_str().ok())
        .filter(|n| is_plain_name(n) && n.to_ascii_lowercase().ends_with(".pdf"))
        .ok_or_else(|| invalid("The suggested file name is not valid."))?;
    Ok(PdfRequest { name, bytes })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(name: Option<&[u8]>, body: InvokeBody) -> Result<(String, usize), AppError> {
        let mut headers = HeaderMap::new();
        if let Some(name) = name {
            let value = tauri::http::HeaderValue::from_bytes(name).unwrap();
            headers.insert(NAME_HEADER, value);
        }
        check(&headers, &body).map(|r| (r.name.to_string(), r.bytes.len()))
    }

    fn pdf(len: usize) -> InvokeBody {
        let mut bytes = b"%PDF-1.3\n".to_vec();
        bytes.resize(len, b' ');
        InvokeBody::Raw(bytes)
    }

    #[test]
    fn accepts_a_pdf_with_a_plain_name() {
        let ok = run(Some(b"atlas-report-2026-12-23.pdf"), pdf(20)).unwrap();
        assert_eq!(ok, ("atlas-report-2026-12-23.pdf".to_string(), 20));
        assert!(run(Some(b"A.PDF"), pdf(20)).is_ok());
    }

    #[test]
    fn refuses_a_path_another_type_or_no_name() {
        let long = [b"a".repeat(255).as_slice(), b".pdf"].concat();
        for name in [
            &b""[..],
            b"a.csv",
            b"a.pdf.exe",
            b"pdf",
            b"../a.pdf",
            b"dir/a.pdf",
            b"/etc/a.pdf",
            b"dir\\a.pdf",
            b"C:a.pdf",
            b"a\t.pdf",
            b"\xe9.pdf",
            &long,
        ] {
            let e = run(Some(name), pdf(20)).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidInput, "{name:?}");
        }
        assert!(run(None, pdf(20)).is_err());
    }

    #[test]
    fn refuses_what_is_not_a_pdf() {
        let name = Some(&b"a.pdf"[..]);
        for body in [&b""[..], b"%PDF", b" %PDF-1.3", b"<html>", b"MZ%PDF-"] {
            assert!(run(name, InvokeBody::Raw(body.to_vec())).is_err());
        }
        let text = InvokeBody::Json(serde_json::json!("%PDF-1.3"));
        assert!(run(name, text).is_err());
    }

    #[test]
    fn caps_the_size() {
        let name = Some(&b"a.pdf"[..]);
        assert!(run(name, pdf(MAX_BYTES)).is_ok());
        assert!(run(name, pdf(MAX_BYTES + 1)).is_err());
    }
}
