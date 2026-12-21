# 0010: Restricted Kerberos SPN override

Status: Accepted
Date: 2026-12-21

## Context

Self-hosted Azure DevOps Server instances behind a DNS alias (CNAME) or load balancer sometimes have their HTTP service principal name (SPN) registered only on the real host name. Without an override, Windows SSPI requests `HTTP/<alias>` and Kerberos sign-in fails. Allowing an arbitrary SPN override, however, would let tampered or shared settings or social engineering direct a Kerberos ticket to an unrelated service, and risks ticket relay to a target that does not enforce Extended Protection.

## Decision

adomap supports an optional Kerberos SPN override (`Connection.kerberos_spn`) under narrow restrictions:

- **Settings only**: configured only in the desktop **Settings** dialog (stored in `settings.json`). There is no CLI flag or environment variable; `adomap-cli` uses the SPN saved in the app's settings.
- **HTTP service only**: must match `HTTP/<host>` or `HTTP/<host>:<port>` (uppercase `HTTP`, ASCII DNS host labels, optional port 1 to 65535, no whitespace, at most 255 characters). An `@REALM` suffix is refused; the realm comes from `krb5.conf` (`[domain_realm]` or `default_realm`) on Linux and from Active Directory on Windows.
- **Same-domain rule**: enforced in core (`checked_kerberos_spn` and `check_kerberos_spn_host`) at three points: `Settings::normalized` (when Windows sign-in is selected), `DefaultAuthFactory` (against the connection's `server_url`, parsed with `validate_server_url`), and `NegotiateAuthenticator::begin` (against the host the transport connects to). At most one trailing dot is trimmed from the server host before comparing. The SPN host (case-insensitive, ignoring port) must equal the server URL host or share the same parent domain (the host minus its first label, where that parent contains a dot). Server URLs using an IP address cannot use an override. Validation errors are fixed strings that never include the SPN or host value.
- **Kerberos only, NTLM excluded**: when an override is set, NTLM is excluded at both the HTTP-scheme level and the security-package level, and Kerberos with mutual authentication is required:
  - Any OS: if the server offers only `NTLM`, sign-in fails with a fixed error instead of falling back to NTLM.
  - Linux (GSSAPI): the override is imported as `GSS_NT_KRB5_PRINCIPAL` (skipping DNS canonicalization) and uses the Kerberos mechanism (`GSS_MECH_KRB5`) directly instead of SPNEGO, sending a raw Kerberos token under `Negotiate` so GSSAPI cannot negotiate another mechanism such as `gss-ntlmssp`. Without an override, SPNEGO is used as before.
  - Windows (SSPI): credentials are acquired with `SEC_WINNT_AUTH_IDENTITY_EXW` (logged-on user, no user name or password) and package list `!ntlm`, and the override is passed straight through as the target name. When the context completes, adomap queries `SECPKG_ATTR_NEGOTIATION_INFO` and requires the negotiated package to be `Kerberos` with mutual authentication (`ISC_RET_MUTUAL_AUTH`), failing with a fixed error otherwise.
- **Existing protections kept**: no delegation flag is requested; mutual authentication and TLS channel binding (`tls-server-end-point`) remain unchanged. Diagnose mode traces remain unchanged and do not record the SPN.
- **User confirmation and server-change reset**: the Settings dialog shows a confirmation step with the server host and SPN as plain text before saving whenever an SPN is new, changed, or paired with a different server URL. Saving a changed server URL drops a saved SPN when sign-in is not Windows; switching away from Windows sign-in without changing the server URL keeps the saved SPN unvalidated until Windows sign-in is selected again.

## Alternatives considered

- Any `HTTP/` SPN with documentation warnings only: tampered or shared settings and social engineering could direct a Kerberos ticket to an unrelated service.
- Settings only without a domain rule: prevents command-line injection, but a modified settings file or pasted SPN could still target another domain.
- Require the SPN host to resolve to the same IP addresses as the server: DNS replies can be spoofed, and load balancers or multi-homed hosts legitimately resolve to different addresses.
- No override, relying only on server `setspn` registration or `krb5.conf` canonicalization: leaves Windows SSPI users without a client-side workaround when they cannot change Active Directory SPNs.

## Verification

- **Linux client (with override)**: first token is a raw Kerberos token (OID `1.2.840.113554.1.2.2`), IIS accepts it under `Negotiate`, and mutual authentication completes. An unknown principal fails before any token is sent. An NTLM-only server offer is refused with no token sent.
- **Windows domain-joined client (with override)**: first token is SPNEGO without the NTLM mechanism OID, and sign-in succeeds with negotiated package `Kerberos`. An unknown principal fails in SSPI (`0x8009030e`, no credentials available) with no token sent. Without an override on the same machine, the SPNEGO token continues to list NTLM.

## Consequences

- Good: unblocks Windows integrated sign-in behind DNS aliases and load balancers on both Windows and Linux while scoping tickets to the server's own domain, enforcing Kerberos with mutual authentication, and surfacing override changes for explicit user confirmation.
- Bad: does not support cross-domain SPN aliases or IP-literal server URLs, and cannot by itself prevent ticket relay within the same domain unless the server enforces IIS Extended Protection.
- Known limitation: the same-parent check does not consult the Public Suffix List, so a server whose host is a registrable domain directly under a two-label public suffix (for example `example.co.uk`, parent `co.uk`) allows SPNs for any `<name>.co.uk`.
