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
- **Token storage**: desktop credentials stay in the OS keyring, keyed per normalized server URL and collection. On macOS, the app also holds the personal access token or Entra refresh token in memory until exit. Saving, clearing or replacing the sign-in, or changing the server, collection or sign-in method drops this copy. CLI login or logout invalidates it before the next request. A server refusal leaves the personal access token in memory. After a refused refresh or process detection, your next **Refresh**, **Try again** or settings save drops it. A refresh token Microsoft refuses is deleted from the keychain and memory, unless a newer one is there. A token saved for `https` is never sent to `http` or another host. adomap does not write its token to settings files, the cache or logs. If a server returns the token in its own data, adomap can still cache it (see [Known limitations](#known-limitations)). The web extension never stores a token.
- **Personal access token**: sent as HTTP Basic auth with an empty user name, once per request. A 401 response is not retried.
- **Microsoft Entra ID (Services only)**: signs in through the browser (or device-code fallback) with a work or school account. The refresh token is saved in the OS keyring only, under its own `entra:` key. Microsoft renews it about every hour. Inside one process, only one renewal per connection runs at a time: requests that need it wait and share its result, but never with another account or connection. On macOS, the renewed token stays in memory and is saved to the keychain about every four hours of use. It is saved only if the keychain entry is still the one adomap read. If adomap quits before then, it uses the older saved token at the next start. On Windows and Linux, the desktop app saves each renewed token at the moment of the renewal, before the request goes on, and only over the last token it knows to be saved. A login or logout in the app in between wins. An `adomap-cli` login or logout at the very moment of the save can leave no saved sign-in or, rarely, the old one. If the save fails, the request goes on with the renewed token and the save is tried again at the next renewal and at the end of the request. If every try fails, the older token stays in the keyring. `adomap-cli` read commands and the MCP server never save a renewed token. The access token stays in memory only. Entra ID tokens are sent only to `https://dev.azure.com` or `https://<org>.visualstudio.com` over HTTPS.
- **Windows account (Windows, Server only)**: uses the signed-in Windows account through SSPI (Negotiate, or NTLM only when the server offers only NTLM), with TLS channel binding and mutual authentication. Requires HTTPS.
- **Kerberos ticket (experimental, Linux, Server only)**: uses the Kerberos ticket from `kinit` (Kerberos over SPNEGO through GSSAPI), with TLS channel binding and mutual authentication. Requires HTTPS. Neither option is available on macOS.
- **TLS**: certificates are always verified against the OS trust store plus an optional PEM file (regular file, at most 1 MiB). There is no option to ignore certificate errors. Plain HTTP works only when **Allow plain HTTP** is checked.
- **Redirects**: redirects are never followed.
- **Web extension origin**: on Azure DevOps Server, requests go only to the page's own origin. On Azure DevOps Services, pages served from the Marketplace CDN (`https://<publisher>.gallerycdn.vsassets.io`) may reach only `https://dev.azure.com/<org>/` or `https://<org>.visualstudio.com/<collection>/`.
- **Desktop surface**: the page can call only a fixed set of app commands. It has no direct file system, shell, or opener access. Two commands save an export (CSV or JSON, and PDF): they write only to the file you pick in the system's Save dialog. The CSP is strict. On Unix, the app data folder is mode `0700` and its files are mode `0600`.
- **Releases**: actions are pinned by commit SHA with minimal permissions. Packages carry build provenance attestations. Windows packages are signed with Azure Artifact Signing through GitHub OIDC from the protected `release` environment, with no long-lived secret. See [docs/setup.md](docs/setup.md#verify-a-download) to verify a download.

## Known limitations

- adomap removes the token it sent from server error messages: as plain text, in Base64 and percent-encoded. In errors about the web extension's settings documents, it looks for the plain token only. It does not recognize double encoding or Base64 of a longer text that contains the token. A server that echoes the token in one of these forms could expose it in the app (#44).
- adomap does not search successful answers for the token. If a server writes a token into its own data, such as a work item title, adomap shows it and caches it.
- An imported profile's WIQL filter is added as written, in brackets after the project condition. adomap refuses a filter that would close these brackets. The filter can hide work items, but it cannot add items from other projects (#45).
- The token is not zeroized in memory (#45). On macOS, the copy held while the app runs is not overwritten when it is dropped.
