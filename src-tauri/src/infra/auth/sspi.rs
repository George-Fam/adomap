//! Negotiate on Windows: SSPI for the logged-on user. `Negotiate` (Kerberos, NTLM inside
//! SPNEGO), or the `NTLM` package when the server offers only NTLM. Target `HTTP/<host>`.
//! The channel binding goes in a `SECBUFFER_CHANNEL_BINDINGS` buffer on every call.
//! Not compiled on the Linux CI host and not checked against a real server yet.
use std::ffi::c_void;
use std::{mem, ptr, slice};

use windows::core::{HRESULT, PCWSTR};
use windows::Win32::Foundation::{SEC_E_OK, SEC_I_COMPLETE_AND_CONTINUE, SEC_I_COMPLETE_NEEDED};
use windows::Win32::Security::Authentication::Identity::{
    AcquireCredentialsHandleW, CompleteAuthToken, DeleteSecurityContext, FreeContextBuffer,
    FreeCredentialsHandle, InitializeSecurityContextW, SecBuffer, SecBufferDesc,
    ISC_REQ_ALLOCATE_MEMORY, ISC_REQ_MUTUAL_AUTH, ISC_RET_MUTUAL_AUTH, SECBUFFER_CHANNEL_BINDINGS,
    SECBUFFER_TOKEN, SECBUFFER_VERSION, SECPKG_CRED_OUTBOUND, SECURITY_NATIVE_DREP,
    SEC_CHANNEL_BINDINGS,
};
use windows::Win32::Security::Credentials::SecHandle;

use crate::domain::error::{AppError, ErrorCode};

use super::negotiate::{AuthContext, Scheme};

struct SspiContext {
    cred: SecHandle,
    /// Set after the first `InitializeSecurityContextW` call.
    ctx: Option<SecHandle>,
    target: Vec<u16>,
    complete: bool,
    /// `ISC_RET_MUTUAL_AUTH` was reported once established. SSPI reports it for NTLM too.
    mutual: bool,
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn failed(code: HRESULT) -> AppError {
    // The system text of the status code, never a token.
    let detail: String = code.message().chars().take(300).collect();
    AppError::new(
        ErrorCode::Auth,
        format!(
            "Windows sign-in failed ({detail}, {:#010x}).",
            code.0 as u32
        ),
    )
}

/// `SEC_CHANNEL_BINDINGS` header followed by the application data, as SSPI expects.
fn binding_buffer(application_data: &[u8]) -> Vec<u8> {
    let header = SEC_CHANNEL_BINDINGS {
        cbApplicationDataLength: application_data.len() as u32,
        dwApplicationDataOffset: mem::size_of::<SEC_CHANNEL_BINDINGS>() as u32,
        ..Default::default()
    };
    // SAFETY: `SEC_CHANNEL_BINDINGS` is a `repr(C)` struct of `u32`s without padding.
    let header = unsafe {
        slice::from_raw_parts(
            (&header as *const SEC_CHANNEL_BINDINGS).cast::<u8>(),
            mem::size_of::<SEC_CHANNEL_BINDINGS>(),
        )
    };
    [header, application_data].concat()
}

pub fn start(scheme: Scheme, host: &str) -> Result<Option<Box<dyn AuthContext>>, AppError> {
    let package = wide(match scheme {
        Scheme::Negotiate => "Negotiate",
        Scheme::Ntlm => "NTLM",
    });
    let mut cred = SecHandle::default();
    // SAFETY: `package` is a NUL-terminated UTF-16 string that outlives the call; `cred` is a
    // valid out pointer. No principal or auth data: the logged-on user's credentials.
    unsafe {
        AcquireCredentialsHandleW(
            PCWSTR::null(),
            PCWSTR(package.as_ptr()),
            SECPKG_CRED_OUTBOUND,
            None,
            None,
            None,
            None,
            &mut cred,
            None,
        )
    }
    .map_err(|e| failed(e.code()))?;
    Ok(Some(Box::new(SspiContext {
        cred,
        ctx: None,
        target: wide(&format!("HTTP/{host}")),
        complete: false,
        mutual: false,
    })))
}

impl AuthContext for SspiContext {
    fn step(
        &mut self,
        input: Option<&[u8]>,
        binding: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>, AppError> {
        if self.complete {
            return Ok(None);
        }
        let binding = binding.map(binding_buffer);
        let mut in_buffers = Vec::with_capacity(2);
        if let Some(token) = input {
            in_buffers.push(SecBuffer {
                cbBuffer: token.len() as u32,
                BufferType: SECBUFFER_TOKEN,
                pvBuffer: token.as_ptr() as *mut c_void,
            });
        }
        if let Some(binding) = &binding {
            in_buffers.push(SecBuffer {
                cbBuffer: binding.len() as u32,
                BufferType: SECBUFFER_CHANNEL_BINDINGS,
                pvBuffer: binding.as_ptr() as *mut c_void,
            });
        }
        let in_desc = SecBufferDesc {
            ulVersion: SECBUFFER_VERSION,
            cBuffers: in_buffers.len() as u32,
            pBuffers: in_buffers.as_mut_ptr(),
        };
        // SSPI allocates the output token (`ISC_REQ_ALLOCATE_MEMORY`); freed below.
        let mut out_buffer = SecBuffer {
            cbBuffer: 0,
            BufferType: SECBUFFER_TOKEN,
            pvBuffer: ptr::null_mut(),
        };
        let mut out_desc = SecBufferDesc {
            ulVersion: SECBUFFER_VERSION,
            cBuffers: 1,
            pBuffers: &mut out_buffer,
        };
        let mut new_ctx = self.ctx.unwrap_or_default();
        let mut attributes = 0u32;
        // SAFETY: every pointer refers to a live local or field for the whole call: the input
        // token and binding buffers, the target name (NUL-terminated), the descriptors and the
        // handles. On later calls the context handle is passed in and updated in place.
        let status = unsafe {
            InitializeSecurityContextW(
                Some(&self.cred as *const SecHandle),
                self.ctx.as_ref().map(|c| c as *const SecHandle),
                Some(self.target.as_ptr()),
                ISC_REQ_MUTUAL_AUTH | ISC_REQ_ALLOCATE_MEMORY,
                0,
                SECURITY_NATIVE_DREP,
                (!in_buffers.is_empty()).then_some(&in_desc as *const SecBufferDesc),
                0,
                Some(&mut new_ctx as *mut SecHandle),
                Some(&mut out_desc as *mut SecBufferDesc),
                &mut attributes,
                None,
            )
        };
        if status.is_ok() {
            self.ctx = Some(new_ctx);
        }
        // SAFETY: when SSPI set `pvBuffer`, it points to `cbBuffer` bytes it allocated; they
        // are copied, then freed once.
        let token = unsafe {
            if out_buffer.pvBuffer.is_null() {
                None
            } else {
                let bytes = slice::from_raw_parts(
                    out_buffer.pvBuffer.cast::<u8>(),
                    out_buffer.cbBuffer as usize,
                )
                .to_vec();
                Some(bytes)
            }
        };
        if status.is_err() {
            if !out_buffer.pvBuffer.is_null() {
                // SAFETY: allocated by SSPI above, not freed yet.
                let _ = unsafe { FreeContextBuffer(out_buffer.pvBuffer) };
            }
            return Err(failed(status));
        }
        if status == SEC_I_COMPLETE_NEEDED || status == SEC_I_COMPLETE_AND_CONTINUE {
            if let Some(ctx) = &self.ctx {
                // SAFETY: `ctx` is the live context and `out_desc` still holds its token.
                if let Err(e) = unsafe { CompleteAuthToken(ctx, &out_desc) } {
                    if !out_buffer.pvBuffer.is_null() {
                        // SAFETY: as above.
                        let _ = unsafe { FreeContextBuffer(out_buffer.pvBuffer) };
                    }
                    return Err(failed(e.code()));
                }
            }
        }
        if !out_buffer.pvBuffer.is_null() {
            // SAFETY: allocated by SSPI above, copied into `token`, not freed yet.
            let _ = unsafe { FreeContextBuffer(out_buffer.pvBuffer) };
        }
        self.complete = status == SEC_E_OK || status == SEC_I_COMPLETE_NEEDED;
        // Requested is not granted. Recorded, not required: see `NegotiateExchange::finish`.
        self.mutual = self.complete && attributes & ISC_RET_MUTUAL_AUTH != 0;
        Ok(token.filter(|t| !t.is_empty()))
    }

    fn is_complete(&self) -> bool {
        self.complete
    }

    fn mutual_auth(&self) -> bool {
        self.mutual
    }
}

impl Drop for SspiContext {
    fn drop(&mut self) {
        // SAFETY: both handles were created by SSPI for this context and are released once.
        unsafe {
            if let Some(ctx) = &self.ctx {
                let _ = DeleteSecurityContext(ctx);
            }
            let _ = FreeCredentialsHandle(&self.cred);
        }
    }
}
