# Releasing

For the maintainer: how to cut and publish a release of adomap.

A release is one manual run of the `release` workflow (`.github/workflows/release.yml`). It bumps the version, builds every package (the desktop app and the web extension), then creates the tag and publishes the GitHub Release. Optionally it then uploads the extension to the Visual Studio Marketplace.

## Cut a release

On GitHub: Actions -> release -> Run workflow, on `main`. Or:

```sh
gh workflow run release.yml --ref main -f bump=patch
gh workflow run release.yml --ref main -f bump=exact -f version=1.0.0
```

`bump` is `patch`, `minor`, `major` or `exact` (with `version`).

What the run does:

```mermaid
%%{init: {
  "theme": "base",
  "flowchart": { "curve": "basis", "nodeSpacing": 28, "rankSpacing": 44, "padding": 14 },
  "themeVariables": {
    "fontFamily": "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
    "fontSize": "13px",
    "edgeLabelBackground": "#ffffff",
    "lineColor": "#475569"
  }
}}%%
flowchart LR
  classDef untrusted fill:#F1F5F9,stroke:#64748B,stroke-width:1.5px,color:#1E293B,rx:8,ry:8
  classDef signing fill:#FFF7ED,stroke:#EA580C,stroke-width:2px,color:#7C2D12,rx:8,ry:8
  classDef trusted fill:#ECFDF5,stroke:#059669,stroke-width:2px,color:#065F46,rx:8,ry:8

  Check("<b>check</b><br/>ci-checks.sh<br/><i>read-only · runs deps</i>"):::untrusted

  Prepare("<b>prepare</b><br/>bump + push commit<br/><i>no deps · write</i>"):::trusted

  subgraph Builds["Parallel Package Builds"]
    direction TB
    Win("<b>build-windows ×2</b><br/>x64 + ARM64 (build.yml)<br/><i>OIDC signing · release env</i>"):::signing
    Other("<b>build-other ×3</b><br/>Linux ×2 + macOS (build.yml)<br/><i>read-only · no OIDC</i>"):::untrusted
    Ext("<b>build-extension</b><br/>.vsix<br/><i>read-only · no OIDC</i>"):::untrusted
    Sign("<b>sign-extension</b><br/>sign CLI, no npm/cargo<br/><i>OIDC signing · release env</i>"):::signing
    Ext --> Sign
  end

  subgraph Publish["Privileged Finish (no dependency code)"]
    direction LR
    Attest("<b>attest</b><br/>provenance for all packages"):::trusted
    Rel("<b>release</b><br/>verify files · SHA256SUMS · tag · publish"):::trusted
    Market("<b>publish-marketplace</b><br/>curl upload · OIDC<br/><i>marketplace env · optional</i>"):::trusted
    Attest --> Rel
    Rel --> Market
  end

  Check --> Prepare
  Prepare --> Win
  Prepare --> Other
  Prepare --> Ext
  Win --> Attest
  Other --> Attest
  Sign --> Attest

  style Builds fill:#FAFAFA,stroke:#CBD5E1,stroke-width:1.5px,color:#334155
  style Publish fill:#F0FDF4,stroke:#86EFAC,stroke-width:1.5px,color:#065F46
```

1. `check`: runs `scripts/ci-checks.sh`.
2. `prepare`: computes the version, fails if it is lower than the current one or if tag `vX.Y.Z` exists, runs `scripts/bump-version.sh`, checks that only the version lines changed, commits `chore(release): vX.Y.Z` and pushes it to `main`.
3. `build-windows` (2 jobs) and `build-other` (3 jobs): build that commit and upload the packages as workflow artifacts. The build steps are in `.github/workflows/build.yml`, which both call.
4. `build-extension`: builds the web extension `.vsix` from that commit with `scripts/build-vsix.sh`. `sign-extension` then signs it (see [Extension signing](#extension-signing)).
5. `attest`: creates the build attestation for the 12 packages.
6. `release`: only if everything before passed. Its `needs` lists only `attest`, which waits for every build, plus the jobs whose outputs it reads (`prepare`, `sign-extension`): GitHub skips a job when a job it waits for, directly or through another, failed, but outputs are only readable from direct `needs`. Checks that exactly the 12 expected files are there, that no file name came from two artifacts, and that the `.vsix` has the SHA-256 `sign-extension` output. Then it writes `SHA256SUMS` for them, then creates tag `vX.Y.Z` on the bump commit and publishes the release with generated notes.
7. `publish-marketplace`: only if `release` passed and the repository variable `MARKETPLACE_PUBLISH` is `true`. Uploads the released `.vsix` to the Marketplace (see [Marketplace](#marketplace)).
8. `build-mcp` and `publish-npm`: the npm package `adomap-mcp` (see [npm](#npm)).

Jobs that run dependency code (`check`, `build-windows`, `build-other`, `build-extension`, `build-mcp`) have a read-only token: they cannot push, attest or publish. The `build-windows` jobs can also request a GitHub OIDC token, which signing needs; Azure accepts it only from the `release` environment. `check`, `build-other`, `build-extension` and `build-mcp` hold no OIDC permission. `sign-extension` also holds an OIDC token for signing, in the `release` environment, but runs no npm or cargo code: only this repository's release scripts and the pinned signing CLI. Jobs that can push, attest or publish (`prepare`, `attest`, `release`, `publish-marketplace`, `publish-npm`) run no dependency code. Keep it that way when changing the workflow.

The desktop build jobs cache compiled Rust dependencies between runs (GitHub drops a cache unused for 7 days). A cache written by a compromised dependency on `main` could carry over into later builds; if that is ever suspected, delete the repository's Actions caches before releasing. `build-extension` uses no cache. The signing tools are installed fresh every time and never come from a cache. A release takes about 15 to 20 minutes.

With signing and Marketplace upload on, a release waits for an approval of the `release` environment in each of `build-windows` (2) and `sign-extension`, and of the `marketplace` environment in `publish-marketplace`.

The release is public as soon as the run ends.

## Packages

| Platform | Files |
|---|---|
| Windows x64, ARM64 | `adomap-windows-<arch>-setup.exe` (NSIS, per-user, no admin rights), `adomap-windows-<arch>-portable.zip` |
| Linux x64, ARM64 | `adomap-linux-<arch>.deb`, `.rpm`, `.AppImage` |
| macOS | `adomap-macos-universal.dmg` (Apple Silicon and Intel) |
| Web extension | `adomap-extension.vsix` (Azure DevOps Server and Services) |

The release also has `SHA256SUMS`, the SHA-256 of every package.

- File names carry no version, so `releases/latest/download/<name>` always points to the newest one.
- Linux packages are built on Ubuntu 24.04 and need glibc 2.39 or later.
- Windows ARM64 is cross-compiled on the x64 runner, because the signing tool does not run on ARM runners.
- macOS is ad-hoc signed and not notarized. Gatekeeper blocks the first launch (see the README).
- Every desktop package holds `adomap-cli` next to the app ([cli.md](cli.md)). It is its own crate (`crates/adomap-cli`, no Tauri), so each build job first builds it with `scripts/release/build-cli.sh` (`cargo build -p adomap-cli --release`; for macOS both architectures, joined with `lipo`) into `src-tauri/binaries/adomap-cli-<target triple>`, and every `tauri` command gets `--config src-tauri/tauri.adomap-cli.conf.json`, which bundles that file as an `externalBin` under the name `adomap-cli`. `scripts/release/collect.sh` fails if the `.deb`, the `.rpm` or the macOS app lacks it.

## Dry run

```sh
gh workflow run release.yml --ref <branch> -f dry_run=true
```

Builds the packages from any branch. No checks, no bump, no push, no signing, no attestation, no release, no Marketplace upload. The packages stay as workflow artifacts for 7 days; the unsigned `.vsix` is the `extension-unsigned` artifact. Use it after changing the workflow, the bundle configuration or a native dependency.

## When a run fails

- A build fails: no tag and no release exist. The bump commit is already on `main`. Fix the cause, then either "Re-run failed jobs" on the same run (if the fix is not in the repository), or push the fix and run again with `bump=exact` and the same version. `prepare` makes no new commit when the files already hold that version.
- `prepare` fails on push: `main` moved during the checks. Run again.
- `release` fails after the tag was created: delete the release and the tag on GitHub, then re-run the job. It refuses to publish onto an existing tag.
- `publish-marketplace` fails: the GitHub Release is already out. Re-run that job alone; it uploads the same file. If the Marketplace already has that version, expect it to reject the upload: release a new version instead.

The bump commit is pushed with the workflow's own token, so it does not start the `ci` workflow. If `main` gets a ruleset that requires pull requests or status checks, that push is rejected; the workflow then needs a GitHub App token that is on the ruleset's bypass list.

## Version files

The version lives in `src-tauri/Cargo.toml` (Tauri reads it from there), `crates/adomap-core/Cargo.toml`, `crates/adomap-app/Cargo.toml`, `crates/adomap-cli/Cargo.toml` (`adomap-cli --version` prints it), `crates/adomap-wasm/Cargo.toml`, `Cargo.lock`, `package.json`, `package-lock.json`, for the web extension `extension/vss-extension.json`, `extension/package.json` and `extension/package-lock.json`, and for the MCP package `mcp/package.json` and `mcp/package-lock.json`. The bump commit changes only those version lines.

```sh
scripts/check-version.sh            # fails if they disagree; part of ci-checks
scripts/bump-version.sh patch       # or minor, major, X.Y.Z; edits the files, no commit
```

## Windows signing

Windows packages are signed with Azure Artifact Signing when the repository variable `AZURE_SIGNING_ACCOUNT` is set. Otherwise they are built unsigned and the run shows a warning. Once signing works, set the repository variable `REQUIRE_SIGNING` to `true`: a release then fails instead of shipping unsigned.

The Windows job compiles first with no Azure access. It then logs in to Azure with GitHub OIDC (`azure/login`, no client secret), runs `tauri bundle` with a `signCommand` that calls `signtool` from the Windows SDK with Microsoft's Artifact Signing dlib (NuGet package `Microsoft.ArtifactSigning.Client`), and logs out and deletes the Azure CLI token cache right after, even if bundling failed. The dlib only uses the Azure CLI login; every other credential type is excluded in its metadata file. It signs `adomap-cli.exe` first, in place in `src-tauri/binaries/` with the same command (`scripts/release/windows-sign-file.ps1`): it is built from its own crate before the Azure login, so Tauri does not sign it as a binary of the app's crate. Then `tauri bundle` signs the app executable and the NSIS installer and uninstaller, and packs that signed `adomap-cli.exe`; then the portable executable is signed. The job then fails unless the executable, `adomap-cli.exe` and the installer have a valid signature. The portable zip holds both executables. The dlib is downloaded fresh on every run, never from a cache, with a pinned version and SHA-256 (`scripts/release/windows-sign-setup.ps1`). Local builds are never signed.

Of the desktop builds, only the `build-windows` jobs may request an OIDC token (`id-token: write`); `build-other` has no OIDC permission (`sign-extension` and `publish-marketplace` also may, see below). GitHub cannot give a permission to one matrix leg only, so the Windows and the other builds are separate jobs that call the same `build.yml`. `build.yml` declares no permissions and gets those of the calling job. Azure accepts only a token from the `release` environment, which among the desktop builds only the signed Windows build gets. `build-windows` calls `build.yml` with `secrets: inherit`, because a called workflow sees only the secrets its caller passes. `build.yml` sets the `release` environment on the signed Windows job, so only that job gets the environment's secrets. `build-other` passes no secrets.

<details>
<summary>One-time Azure Artifact Signing &amp; OIDC setup</summary>

In this order:

1. Azure: a pay-as-you-go subscription (free, trial and sponsored subscriptions are not accepted). For an individual, the billing account type must be Individual and the legal name and address must match a government ID. Check the current price and the countries accepted for identity validation first.
2. Register the `Microsoft.CodeSigning` resource provider and create an Artifact Signing account. Billing starts here.
3. Complete identity validation. It can take from 1 to 30 business days.
4. Create a Public Trust certificate profile.
5. Create an app registration, without a client secret. Give it the role "Artifact Signing Certificate Profile Signer" on the certificate profile, and no other role.
6. Add a federated credential to the app registration (the current one is named `github-release-oidc`; this step is for setting it up again). This repository uses GitHub's immutable OIDC subject, so the subject is not `repo:<owner>/adomap:...`. Read its prefix first:

   ```sh
   gh api repos/<owner>/adomap/actions/oidc/customization/sub
   ```

   With `"use_immutable_subject": true`, the prefix is `repo:<owner>@<owner-id>/adomap@<repo-id>`. The subject is that prefix followed by `:environment:release`. In the portal: the app registration -> Certificates & secrets -> Federated credentials -> Add credential -> scenario "Other issuer", issuer `https://token.actions.githubusercontent.com`, that subject, audience `api://AzureADTokenExchange` (the "GitHub Actions" scenario builds the old subject form). Or with the Azure CLI:

   ```sh
   az ad app federated-credential create --id <application-client-id> --parameters '{
     "name": "github-release-oidc",
     "issuer": "https://token.actions.githubusercontent.com",
     "subject": "repo:<owner>@<owner-id>/adomap@<repo-id>:environment:release",
     "audiences": ["api://AzureADTokenExchange"]
   }'
   ```

   Azure accepts any subject when the credential is created. A wrong one only fails later, in the `Azure login` step of a release, at token exchange (an error such as AADSTS70021, no matching federated identity record).

7. GitHub, Settings -> Environments: create `release` with the secrets `AZURE_TENANT_ID` and `AZURE_CLIENT_ID`. Under "Deployment branches and tags" choose "Selected branches and tags" and add `main` ("Protected branches only" allows every branch while none is protected). Add yourself as a required reviewer: each signed build then waits for your approval. Do not add these as repository secrets.
8. GitHub, Settings -> Variables: `AZURE_SIGNING_ENDPOINT` (for example `https://eus.codesigning.azure.net`), `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`. The workflow rejects values with anything but letters, digits and hyphens.

The login uses `allow-no-subscriptions`, because the identity has a role on the certificate profile only. If the login step fails for lack of a subscription, pass `subscription-id` (the subscription that holds the signing account) to `azure/login` instead.

Moving from a client secret: after the first signed release that works with OIDC, delete the client secret in the app registration (Certificates & secrets -> Client secrets) and the `AZURE_CLIENT_SECRET` secret of the `release` environment.

</details>

No long-lived secret exists any more. The remaining risk: code that runs earlier in the same Windows job, such as a build script of a dependency, can request an OIDC token while the job runs and sign with it.

## Extension signing

`signtool` cannot sign a `.vsix`. Microsoft's `sign` CLI can (OPC signing), but it runs on Windows only. So `build-extension` builds the unsigned `.vsix` on Linux with no OIDC permission, and `sign-extension`, a separate Windows job, signs it. `sign-extension` checks out only `scripts/release/` and runs no npm or cargo code.

It uses the same Azure setup as the Windows packages: the same variables (`AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`), the `release` environment only when `AZURE_SIGNING_ACCOUNT` is set, `azure/login` with OIDC, and logout right after. `REQUIRE_SIGNING` works the same: without a signing account the `.vsix` is released unsigned with a warning, or the run fails. `scripts/release/extension-sign.ps1` downloads the `sign` NuGet package fresh on every run with a pinned version and SHA-256, runs it with the machine-wide `dotnet.exe` whose runtimes it checked (not installed as a tool, so nothing else is fetched), allows only the Azure CLI credential, and checks that the package then holds an OPC signature part. That check finds the signature, it does not validate it. The job outputs the SHA-256 of the file it uploads.

Checked: a signed `.vsix` is accepted and validated by the Azure DevOps Server 25H2 gallery (also an unsigned one, with no warning). The Marketplace refuses the signed one ("Invalid Signature"), so it gets the unsigned build (see below).

## Marketplace

The extension is `<publisher>.ado-map` (display name "adomap"), with the publisher and id from `extension/vss-extension.json`. The manifest has `"public": false`, so the listing is private: only organizations it is shared with (on the publisher's manage page) can install it. Making it public is a separate decision.

`publish-marketplace` uses trusted publishing: no PAT and no secret. The Marketplace policy trusts GitHub Actions, repository `<owner>/adomap`, workflow `release.yml`, environment `marketplace`. That is why the job is in `release.yml` itself and not in `build.yml`. Only this job uses the `marketplace` environment. It runs only when the repository variable `MARKETPLACE_PUBLISH` is `true`, after `release` passed. It has only `contents: read` and `id-token: write`, checks out only `scripts/release`, and runs `scripts/release/publish-marketplace.sh`: plain `curl` and `jq`, no npm or `tfx`:

1. Downloads the `extension-unsigned` artifact and stops unless its SHA-256 equals the one `build-extension` output. `attest` attests this file too, although it is not a release asset.
2. Reads the publisher, id and version from `extension.vsixmanifest` inside that file, checks each against a strict pattern, and stops unless the version is the release version. The workflow holds no publisher or extension name. Nothing is sent before these checks pass.
3. Requests a GitHub OIDC token with audience `marketplace.visualstudio.com`.
4. Exchanges it: `POST https://marketplace.visualstudio.com/_apis/gallery/token?api-version=7.2-preview.1` with `Authorization: FederatedToken <token>` and `{"publisherName":"<publisher>"}`. The answer's `credential` is valid 15 minutes.
5. Uploads the `.vsix` as a new version: `PUT https://marketplace.visualstudio.com/_apis/gallery/publishers/<publisher>/extensions/<id>?api-version=7.2-preview.2`, `Content-Type: application/octet-stream`, `Authorization: Basic base64("OAuth:<credential>")`.

It uploads the **unsigned** `.vsix`. The Marketplace accepts the upload of the signed one (HTTP 200), but its validation then refuses it with "Invalid Signature" (v0.3.0, and again v0.3.2 in #82): the OPC signature that `sign` (Artifact Signing) adds is not one it accepts. The signed `.vsix` stays in the GitHub Release for Azure DevOps Server, whose gallery accepts it.

Every token is masked as soon as it is read, and headers go to `curl` on stdin, not on its command line. The log shows only the package identity, HTTP status codes and the error type of a failed call. The Marketplace validates the package after it accepts the upload: the new version shows on the manage page a few minutes later. `curl` allows HTTPS only and verifies TLS.

The job only updates an existing extension. Upload the first version by hand: download `adomap-extension.vsix` from the release, then on the Marketplace publisher's manage page choose New extension -> Azure DevOps and upload it. If the extension does not exist, the job fails with a message saying so.

To turn it on: set the repository variable `MARKETPLACE_PUBLISH` to `true` after the first version is on the Marketplace. First create the `marketplace` environment: GitHub, Settings -> Environments -> New environment `marketplace`, "Deployment branches and tags" -> "Selected branches and tags" -> `main`, yourself as required reviewer, no secrets. The job needs no secret. On the Marketplace, the trusted publishing policy's environment must be `marketplace`.

Why a separate environment: the policy matches the repository, `release.yml` and the environment, and which other claims it checks is not documented. Jobs in `release` that hold `id-token: write` include the signed `build-windows` jobs, which run dependency code. With the policy on `marketplace`, their tokens are refused. Only `publish-marketplace`, which runs only `curl` and `jq`, can publish. The same shape of risk remains for Azure signing in `build-windows`.

Verified with v0.3.1: the token exchange, the update route and `Basic` for the exchanged credential.

## npm

The MCP server `adomap-mcp` ([mcp.md](mcp.md)) is published to npm with the app's version. `build-mcp` (dependency code, read-only token, no OIDC) runs `npm run --prefix mcp check`, sets `repository` in `mcp/package.json` to this repository (npm checks the provenance statement against it), packs `adomap-mcp-X.Y.Z.tgz` and uploads it as the `npm-package` artifact with its SHA-256. It also runs in a dry run. The tarball is not a release asset, and `release` does not wait for `build-mcp`: if `build-mcp` fails, the GitHub Release is still published and only `publish-npm` is skipped. Fix the cause and release again to publish the package.

`publish-npm` runs only if `release` passed and the repository variable `NPM_PUBLISH` is `true`, in the `npm` environment, with only `id-token: write`. No checkout, no `npm ci`: Node 24 and its npm (11.5.1 or later, checked), the tarball checked against the SHA-256 and its `package.json` against the name and version, then `npm publish --provenance --access public --ignore-scripts`. npm trusted publishing exchanges the job's OIDC token: no npm token or secret exists.

To turn it on:

1. npm: on the package's settings, add a trusted publisher: GitHub Actions, this repository, workflow `release.yml`, environment `npm`. If npm needs the package to exist first, publish the first version by hand from the `npm-package` artifact of a dry run (`npm publish adomap-mcp-X.Y.Z.tgz --access public`), then add the trusted publisher.
2. GitHub, Settings -> Environments: create `npm`, "Selected branches and tags" -> `main`, yourself as required reviewer, no secrets.
3. Set the repository variable `NPM_PUBLISH` to `true`.

Not verified yet: the first trusted publish, and that npm accepts the OIDC token with this repository's immutable subject claim (see the Azure setup above).

## Verify a download

Every package has a build attestation that proves it was built by the release workflow on `main`:

```sh
gh attestation verify adomap-linux-x64.deb -R <owner>/adomap \
  --signer-workflow <owner>/adomap/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

`-R` alone accepts an attestation from any workflow and branch of the repository.

Or compare with `SHA256SUMS` from the same release (this proves only that the file matches the list):

```sh
sha256sum -c --ignore-missing SHA256SUMS
```
