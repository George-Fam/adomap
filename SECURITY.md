# Security

How to report a vulnerability and how adomap protects your server and credentials.

## Report a vulnerability

Use GitHub private vulnerability reporting. Open the **Security** tab of this repository and choose **Report a vulnerability**.

- Do not open a public issue.
- Include the adomap version and steps to reproduce.
- Do not include real server data, host names, or tokens. Use `example.com` and placeholders.

Supported versions: the latest release only. adomap is an early release.

## Security model

- **Read-only**: every REST transport sends `GET` and `OPTIONS` under the configured collection, and `POST` only to the WIQL and `workitemsbatch` endpoints of the project. One function (`check_allowed`) checks every request, requires the same scheme, host, and port as the server, and refuses credentials in URLs. The web extension writes only its own shared settings documents through the Extension SDK data manager.
- **Token storage**: in the desktop app, credentials live in the OS keyring only, keyed per normalized server URL and collection. A token saved for `https` is never sent to `http` or to another host. Tokens are never written to settings files, the cache, or logs. The web extension never stores a token.
- **Personal access token**: sent as HTTP Basic auth with an empty user name, once per request. A 401 response is not retried.
- **Microsoft Entra ID (Services only)**: signs in through the browser (or device-code fallback) with a work or school account. The refresh token lives in the OS keyring under its own `entra:` key, and the access token stays in memory only. Entra ID tokens are sent only to `https://dev.azure.com` or `https://<org>.visualstudio.com` over HTTPS.
- **Windows account (Windows, Server only)**: uses the signed-in Windows account through SSPI (Negotiate, or NTLM only when the server offers only NTLM), with TLS channel binding and mutual authentication. Requires HTTPS.
- **Kerberos ticket (experimental, Linux, Server only)**: uses the Kerberos ticket from `kinit` (Kerberos over SPNEGO through GSSAPI), with TLS channel binding and mutual authentication. Requires HTTPS. Neither option is available on macOS.
- **TLS**: certificates are always verified against the OS trust store plus an optional PEM file (regular file, at most 1 MiB). There is no option to ignore certificate errors. Plain HTTP works only when **Allow plain HTTP** is checked.
- **Redirects**: redirects are never followed.
- **Web extension origin**: on Azure DevOps Server, requests go only to the page's own origin. On Azure DevOps Services, pages served from the Marketplace CDN (`https://<publisher>.gallerycdn.vsassets.io`) may reach only `https://dev.azure.com/<org>/` or `https://<org>.visualstudio.com/<collection>/`.
- **Desktop surface**: the page can call only a fixed set of app commands. It has no direct file system, shell, or opener access. Two commands save an export (CSV or JSON, and PDF): they write only to the file you pick in the system's Save dialog. The CSP is strict. On Unix, the app data folder is mode `0700` and its files are mode `0600`.
- **Releases**: actions are pinned by commit SHA with minimal permissions. Packages carry build provenance attestations. Windows packages are signed with Azure Artifact Signing through GitHub OIDC from the protected `release` environment, with no long-lived secret. See [docs/setup.md](docs/setup.md#verify-a-download) to verify a download.

## Known limitations

- A server that echoes a token back bare in an error message could expose it in the app (#44).
- An imported profile's WIQL filter is inserted as written and can widen the query to other projects you can already read (#45).
- The token is not zeroized in memory (#45).
