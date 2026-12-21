use serde::de::DeserializeOwned;

use crate::domain::error::{AppError, ErrorCode};

use super::transport::{PostEndpoint, Transport};
use super::wire::{BatchRequest, List, WiqlRequest, WiqlResponse, WorkItem};

/// `workitemsbatch` accepts at most 200 IDs.
pub const BATCH_SIZE: usize = 200;

/// A WIQL string literal: `s` in single quotes, its single quotes doubled.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// `[name]` for a field reference name. A name holding a bracket could end the reference
/// and add query text, so it is refused.
pub fn field(name: &str) -> Result<String, AppError> {
    if name.is_empty() || name.contains(['[', ']']) {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            format!("The profile's field name \"{name}\" is not a valid field reference."),
        ));
    }
    Ok(format!("[{name}]"))
}

/// A body that does not fit is the server's fault: `ErrorCode::Server`.
pub fn decode<R: DeserializeOwned>(body: &[u8], what: &str) -> Result<R, AppError> {
    serde_json::from_slice(body).map_err(|e| {
        AppError::new(
            ErrorCode::Server,
            format!("Unexpected response from {what}: {e}"),
        )
    })
}

pub async fn query<T: Transport>(transport: &T, query: String) -> Result<WiqlResponse, AppError> {
    let body = to_body(&WiqlRequest { query })?;
    let bytes = transport.post(PostEndpoint::Wiql, &body).await?;
    decode(&bytes, "wit/wiql")
}

/// Skips `null` entries returned under `errorPolicy: Omit`.
pub async fn work_items<T: Transport>(
    transport: &T,
    ids: &[u32],
    request: impl Fn(Vec<u32>) -> BatchRequest,
) -> Result<Vec<WorkItem>, AppError> {
    let mut out = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(BATCH_SIZE) {
        let body = to_body(&request(chunk.to_vec()))?;
        let bytes = transport.post(PostEndpoint::WorkItemsBatch, &body).await?;
        let list: List<Option<WorkItem>> = decode(&bytes, "wit/workitemsbatch")?;
        out.extend(list.value.into_iter().flatten());
    }
    Ok(out)
}

fn to_body<B: serde::Serialize>(body: &B) -> Result<serde_json::Value, AppError> {
    serde_json::to_value(body)
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not encode the request."))
}
