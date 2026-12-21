//! Kerberos only (SPNEGO by default, or the krb5 mechanism directly when an SPN override is set); NTLM-only servers are not answered. Verified against a test Active Directory realm and IIS (Azure DevOps Server).

use libgssapi::context::{ClientCtx, CtxFlags, SecurityContext};
use libgssapi::name::Name;
use libgssapi::oid::{
    GSS_MECH_KRB5, GSS_MECH_SPNEGO, GSS_NT_HOSTBASED_SERVICE, GSS_NT_KRB5_PRINCIPAL,
};

use crate::domain::error::{AppError, ErrorCode};

use super::negotiate::{AuthContext, Scheme};

struct GssContext {
    ctx: ClientCtx,
}

fn failed(err: libgssapi::error::Error) -> AppError {
    // The GSSAPI status text names the mechanism error, never a token.
    let detail: String = err.to_string().chars().take(300).collect();
    AppError::new(
        ErrorCode::Auth,
        format!(
            "Kerberos sign-in failed ({detail}). Check that you have a Kerberos ticket (kinit) for the server's realm."
        ),
    )
}

pub fn start(
    scheme: Scheme,
    host: &str,
    spn: Option<&str>,
) -> Result<Option<Box<dyn AuthContext>>, AppError> {
    if scheme != Scheme::Negotiate {
        return Ok(None);
    }
    // An explicit SPN uses the krb5 principal type to skip DNS canonicalization and the krb5
    // mechanism directly (no SPNEGO) so GSSAPI cannot fall back to another mechanism such as
    // gss-ntlmssp. Without an override, a host-based name lets MIT Kerberos resolve the host
    // per krb5.conf over SPNEGO.
    let (target, mech) = match spn {
        Some(spn) => (
            Name::new(spn.as_bytes(), Some(GSS_NT_KRB5_PRINCIPAL)),
            GSS_MECH_KRB5,
        ),
        None => (
            Name::new(
                format!("HTTP@{host}").as_bytes(),
                Some(GSS_NT_HOSTBASED_SERVICE),
            ),
            GSS_MECH_SPNEGO,
        ),
    };
    let ctx = ClientCtx::new(
        None,
        target.map_err(failed)?,
        CtxFlags::GSS_C_MUTUAL_FLAG,
        Some(mech),
    );
    Ok(Some(Box::new(GssContext { ctx })))
}

impl AuthContext for GssContext {
    fn step(
        &mut self,
        input: Option<&[u8]>,
        binding: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>, AppError> {
        let out = self.ctx.step(input, binding).map_err(failed)?;
        if self.ctx.is_complete() {
            // Requested is not granted: check that the server was authenticated.
            let flags = self.ctx.flags().map_err(failed)?;
            if !flags.contains(CtxFlags::GSS_C_MUTUAL_FLAG) {
                return Err(AppError::new(
                    ErrorCode::Auth,
                    "Kerberos sign-in did not authenticate the server (no mutual authentication).",
                ));
            }
        }
        Ok(out.map(|buf| buf.to_vec()))
    }

    fn is_complete(&self) -> bool {
        self.ctx.is_complete()
    }

    fn mutual_auth(&self) -> bool {
        // `step` fails on an established context without it.
        self.ctx.is_complete()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHILD: &str = "ADOMAP_GSSAPI_TEST_CHILD";

    // Re-executes in a child process because KRB5CCNAME must not be mutated in a multi-threaded
    // test runner.
    #[test]
    fn no_ticket_is_an_auth_error_and_ntlm_is_not_answered() {
        assert!(start(Scheme::Ntlm, "tfs.example.com", None)
            .unwrap()
            .is_none());
        if std::env::var_os(CHILD).is_none() {
            let dir = tempfile::tempdir().unwrap();
            let cache = format!("FILE:{}", dir.path().join("none").display());
            let module = module_path!().split_once("::").map_or("", |(_, m)| m);
            let name = format!("{module}::no_ticket_is_an_auth_error_and_ntlm_is_not_answered");
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([name.as_str(), "--exact", "--test-threads=1"])
                .env(CHILD, "1")
                .env("KRB5CCNAME", &cache)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(output.status.success(), "{stdout}");
            assert!(stdout.contains("1 passed"), "{stdout}");
            return;
        }
        for spn in [None, Some("HTTP/tfs01.example.com")] {
            let mut ctx = start(Scheme::Negotiate, "tfs.example.com", spn)
                .unwrap()
                .unwrap();
            let err = ctx.step(None, None).unwrap_err();
            assert_eq!(err.code, ErrorCode::Auth);
            assert!(
                err.message.starts_with("Kerberos sign-in failed"),
                "{}",
                err.message
            );
            assert!(!ctx.is_complete());
        }
    }
}
