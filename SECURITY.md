# Security

## Report a vulnerability

Use GitHub private vulnerability reporting. Open the Security tab of this repository and choose "Report a vulnerability".

- Do not open a public issue.
- Give the adomap version and the steps to reproduce.
- Do not include real server data, host names or tokens. Use `example.com` and placeholders.

Supported versions: the latest release only. adomap is an early release.

## Security model

- Read-only. The HTTP client sends `GET` and `OPTIONS` under the configured collection, and `POST` only to the WIQL and `workitemsbatch` endpoints of the project. One function checks every request. It also requires the same scheme, host and port as the server, and refuses credentials in URLs. It is tested.
- Token storage. The token lives only in the OS keyring. There is one entry per normalised server URL, scheme and host included. A token saved for an `https` URL is never sent to `http` or to another host. The token is not written to settings files, the cache or logs. The page learns only whether a token exists. The token type prints as redacted in Debug output.
- Token use. It is sent as HTTP Basic with an empty user name, once per request. A 401 answer is not retried.
- TLS. Certificates are always verified. The app trusts the OS store and an optional PEM file. There is no option to ignore certificate errors. Plain HTTP works only when "Allow plain HTTP" is set. The settings dialog warns that the token is then sent unencrypted.
- Redirects are not followed.
- Windows integrated sign-in (experimental). Uses Negotiate or NTLM through SSPI on Windows and Kerberos (SPNEGO) through GSSAPI on Linux, with TLS channel binding and mutual authentication. Not supported on macOS.
- Desktop surface. The page can call a fixed set of app commands. It has no file system, shell or opener access. The CSP is strict. Navigation is limited to the app. On Unix the app data folder is mode 0700 and its files are mode 0600.
- Releases. The release workflow builds them. Actions are pinned by commit SHA and permissions are minimal. Packages carry build provenance attestations. Windows packages are signed with Azure Artifact Signing through GitHub OIDC, with no long-lived secret. Only the Windows build jobs can request an OIDC token, and Azure accepts it only from the protected `release` environment. See [docs/setup.md](docs/setup.md#verify-a-download) to verify a download.

## Known limitations

- A server that echoes the token back bare in an error message could get it shown in the app (#44).
- An imported profile's WIQL filter is inserted as written. It can widen the query to other projects the user can already read (#45).
- The CA certificate path is read without a size or file-type check (#45).
- The token is not zeroized in memory (#45).
