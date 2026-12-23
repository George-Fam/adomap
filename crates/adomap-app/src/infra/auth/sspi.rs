//! Windows SSPI backend; not compiled on Linux CI. Verified against a test Azure DevOps Server in a test domain.

use std::ffi::c_void;
use std::{mem, ptr, slice};

use windows::core::{HRESULT, PCWSTR};
use windows::Win32::Foundation::{SEC_E_OK, SEC_I_COMPLETE_AND_CONTINUE, SEC_I_COMPLETE_NEEDED};
use windows::Win32::Security::Authentication::Identity::{
    AcquireCredentialsHandleW, CompleteAuthToken, DeleteSecurityContext, FreeContextBuffer,
    FreeCredentialsHandle, InitializeSecurityContextW, QueryContextAttributesW, SecBuffer,
    SecBufferDesc, SecPkgContext_NegotiationInfoW, ISC_REQ_ALLOCATE_MEMORY, ISC_REQ_MUTUAL_AUTH,
    ISC_RET_MUTUAL_AUTH, SECBUFFER_CHANNEL_BINDINGS, SECBUFFER_TOKEN, SECBUFFER_VERSION,
    SECPKG_ATTR_NEGOTIATION_INFO, SECPKG_CRED_OUTBOUND, SECURITY_NATIVE_DREP, SEC_CHANNEL_BINDINGS,
    SEC_WINNT_AUTH_IDENTITY_EXW, SEC_WINNT_AUTH_IDENTITY_VERSION,
};
use windows::Win32::Security::Credentials::SecHandle;

use crate::domain::error::{AppError, ErrorCode};

use super::negotiate::{AuthContext, Scheme};

struct SspiContext {
    cred: SecHandle,
    ctx: Option<SecHandle>,
    target: Vec<u16>,
    complete: bool,
    mutual: bool,
    kerberos_only: bool,
}

const SEC_WINNT_AUTH_IDENTITY_UNICODE: u32 = 2;

fn not_kerberos() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "Windows sign-in with a Kerberos SPN override did not complete using Kerberos with mutual authentication.",
    )
}

fn negotiated_package(ctx: &SecHandle) -> Result<String, AppError> {
    let mut info = SecPkgContext_NegotiationInfoW::default();
    // SAFETY: ctx is a live security context handle and info is a valid writable
    // SecPkgContext_NegotiationInfoW matching SECPKG_ATTR_NEGOTIATION_INFO.
    unsafe {
        QueryContextAttributesW(
            ctx,
            SECPKG_ATTR_NEGOTIATION_INFO,
            (&mut info as *mut SecPkgContext_NegotiationInfoW).cast(),
        )
    }
    .map_err(|e| failed(e.code()))?;
    if info.PackageInfo.is_null() {
        return Ok(String::new());
    }
    // SAFETY: info.PackageInfo was checked for null and allocated by SSPI, and its non-null
    // Name is a NUL-terminated UTF-16 string; we copy it and then free PackageInfo once.
    unsafe {
        let name = (*info.PackageInfo).Name;
        let name = if name.is_null() {
            String::new()
        } else {
            PCWSTR(name).to_string().unwrap_or_default()
        };
        let _ = FreeContextBuffer(info.PackageInfo.cast());
        Ok(name)
    }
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

fn binding_buffer(application_data: &[u8]) -> Vec<u8> {
    let header = SEC_CHANNEL_BINDINGS {
        cbApplicationDataLength: application_data.len() as u32,
        dwApplicationDataOffset: mem::size_of::<SEC_CHANNEL_BINDINGS>() as u32,
        ..Default::default()
    };
    // SAFETY: SEC_CHANNEL_BINDINGS is a repr(C) struct of u32 fields with no padding and all
    // bytes initialized, so reading its bytes as a u8 slice is valid while header is in scope.
    let header = unsafe {
        slice::from_raw_parts(
            (&header as *const SEC_CHANNEL_BINDINGS).cast::<u8>(),
            mem::size_of::<SEC_CHANNEL_BINDINGS>(),
        )
    };
    [header, application_data].concat()
}

pub fn start(
    scheme: Scheme,
    host: &str,
    spn: Option<&str>,
) -> Result<Option<Box<dyn AuthContext>>, AppError> {
    let package = wide(match scheme {
        Scheme::Negotiate => "Negotiate",
        Scheme::Ntlm => "NTLM",
    });
    let kerberos_only = spn.is_some();
    let mut packages = wide("!ntlm");
    let identity = SEC_WINNT_AUTH_IDENTITY_EXW {
        Version: SEC_WINNT_AUTH_IDENTITY_VERSION,
        Length: mem::size_of::<SEC_WINNT_AUTH_IDENTITY_EXW>() as u32,
        Flags: SEC_WINNT_AUTH_IDENTITY_UNICODE,
        PackageList: packages.as_mut_ptr(),
        PackageListLength: (packages.len() - 1) as u32,
        ..Default::default()
    };
    let auth_data =
        kerberos_only.then_some((&identity as *const SEC_WINNT_AUTH_IDENTITY_EXW).cast::<c_void>());
    let mut cred = SecHandle::default();
    // SAFETY: package is a NUL-terminated UTF-16 string that outlives the call, and cred is a
    // valid writable output handle. Passing a null principal uses the logged-on user's
    // credentials. When an override is set, identity (with no user, domain, or password) and
    // its packages buffer both outlive the call.
    unsafe {
        AcquireCredentialsHandleW(
            PCWSTR::null(),
            PCWSTR(package.as_ptr()),
            SECPKG_CRED_OUTBOUND,
            None,
            auth_data,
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
        // Pass an explicit SPN straight through as the SSPI target name instead of HTTP/<host>.
        target: wide(&spn.map_or_else(|| format!("HTTP/{host}"), str::to_string)),
        complete: false,
        mutual: false,
        kerberos_only,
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
        // SAFETY: Every pointer refers to a live local variable or struct field for the entire
        // call: the input token and channel-binding buffers (read-only inputs), the NUL-terminated
        // target name, the buffer descriptors, and the credential and context handles. On later
        // calls, the existing context handle is passed in and the updated handle is written to
        // new_ctx.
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
        if status.is_err() {
            if !out_buffer.pvBuffer.is_null() {
                // SAFETY: pvBuffer is non-null, was allocated by SSPI above, and has not been freed yet.
                let _ = unsafe { FreeContextBuffer(out_buffer.pvBuffer) };
            }
            return Err(failed(status));
        }
        if status == SEC_I_COMPLETE_NEEDED || status == SEC_I_COMPLETE_AND_CONTINUE {
            if let Some(ctx) = &self.ctx {
                // SAFETY: ctx is a live security context handle and out_desc still points to the
                // unfreed output token buffer.
                if let Err(e) = unsafe { CompleteAuthToken(ctx, &out_desc) } {
                    if !out_buffer.pvBuffer.is_null() {
                        // SAFETY: pvBuffer is non-null, was allocated by SSPI above, and has not been freed yet.
                        let _ = unsafe { FreeContextBuffer(out_buffer.pvBuffer) };
                    }
                    return Err(failed(e.code()));
                }
            }
        }
        // Copy after CompleteAuthToken, which can modify the output token in place.
        // SAFETY: ISC_REQ_ALLOCATE_MEMORY was requested and pvBuffer started as null, so a
        // non-null pvBuffer was allocated by SSPI with cbBuffer valid bytes. Earlier error exits
        // free it and return, so it is still live here, then freed once below and never read again.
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
        if !out_buffer.pvBuffer.is_null() {
            // SAFETY: pvBuffer is non-null, was allocated by SSPI above, its bytes were already
            // copied into token, and it has not been freed yet.
            let _ = unsafe { FreeContextBuffer(out_buffer.pvBuffer) };
        }
        let complete = status == SEC_E_OK || status == SEC_I_COMPLETE_NEEDED;
        if complete && self.kerberos_only {
            let kerberos = match &self.ctx {
                Some(ctx) => negotiated_package(ctx)?.eq_ignore_ascii_case("Kerberos"),
                None => false,
            };
            if !kerberos || attributes & ISC_RET_MUTUAL_AUTH == 0 {
                return Err(not_kerberos());
            }
        }
        self.complete = complete;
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
        // SAFETY: cred and any ctx handle were created by SSPI for this SspiContext and are
        // released once here, with the context deleted before the credentials handle.
        unsafe {
            if let Some(ctx) = &self.ctx {
                let _ = DeleteSecurityContext(ctx);
            }
            let _ = FreeCredentialsHandle(&self.cred);
        }
    }
}
