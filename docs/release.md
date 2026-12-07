# Releasing

A release is one manual run of the `release` workflow (`.github/workflows/release.yml`). It bumps the version, builds every package, then creates the tag and publishes the GitHub Release.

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

  subgraph Builds["Parallel Package Builds (build.yml)"]
    direction TB
    Win("<b>build-windows ×2</b><br/>x64 + ARM64<br/><i>OIDC signing · release env</i>"):::signing
    Other("<b>build-other ×3</b><br/>Linux ×2 + macOS<br/><i>read-only · no OIDC</i>"):::untrusted
  end

  subgraph Publish["Privileged Finish (no dependency code)"]
    direction LR
    Attest("<b>attest</b><br/>provenance for all packages"):::trusted
    Rel("<b>release</b><br/>verify files · tag · publish"):::trusted
    Attest --> Rel
  end

  Check --> Prepare
  Prepare --> Win
  Prepare --> Other
  Win --> Attest
  Other --> Attest

  style Builds fill:#FAFAFA,stroke:#CBD5E1,stroke-width:1.5px,color:#334155
  style Publish fill:#F0FDF4,stroke:#86EFAC,stroke-width:1.5px,color:#065F46
```

1. `check`: runs `scripts/ci-checks.sh`.
2. `prepare`: computes the version, fails if it is lower than the current one or if tag `vX.Y.Z` exists, runs `scripts/bump-version.sh`, checks that only the version lines changed, commits `chore(release): vX.Y.Z` and pushes it to `main`.
3. `build-windows` (2 jobs) and `build-other` (3 jobs): build that commit and upload the packages as workflow artifacts. The build steps are in `.github/workflows/build.yml`, which both call.
4. `attest`: creates the build attestation for the 11 packages.
5. `release`: only if everything before passed. Checks that exactly the 11 expected files are there, then creates tag `vX.Y.Z` on the bump commit and publishes the release with generated notes.

Jobs that run dependency code (`check`, `build-windows`, `build-other`) have a read-only token: they cannot push, attest or publish. The `build-windows` jobs can also request a GitHub OIDC token, which signing needs; Azure accepts it only from the `release` environment. `check` and `build-other` hold no OIDC permission. Jobs that can push, attest or publish (`prepare`, `attest`, `release`) run no dependency code. Keep it that way when changing the workflow.

The build jobs cache compiled Rust dependencies between runs (GitHub drops a cache unused for 7 days). A cache written by a compromised dependency on `main` could carry over into later builds; if that is ever suspected, delete the repository's Actions caches before releasing. The signing tool is installed fresh every time and never comes from a cache. A release takes about 15 to 20 minutes.

The release is public as soon as the run ends.

## Packages

| Platform | Files |
|---|---|
| Windows x64, ARM64 | `adomap-windows-<arch>-setup.exe` (NSIS, per-user, no admin rights), `adomap-windows-<arch>-portable.zip` |
| Linux x64, ARM64 | `adomap-linux-<arch>.deb`, `.rpm`, `.AppImage` |
| macOS | `adomap-macos-universal.dmg` (Apple Silicon and Intel) |

- File names carry no version, so `releases/latest/download/<name>` always points to the newest one.
- Linux packages are built on Ubuntu 24.04 and need glibc 2.39 or later.
- Windows ARM64 is cross-compiled on the x64 runner, because the signing tool does not run on ARM runners.
- macOS is ad-hoc signed and not notarized. Gatekeeper blocks the first launch (see the README).

## Dry run

```sh
gh workflow run release.yml --ref <branch> -f dry_run=true
```

Builds the packages from any branch. No checks, no bump, no push, no signing, no attestation, no release. The packages stay as workflow artifacts for 7 days. Use it after changing the workflow, the bundle configuration or a native dependency.

## When a run fails

- A build fails: no tag and no release exist. The bump commit is already on `main`. Fix the cause, then either "Re-run failed jobs" on the same run (if the fix is not in the repository), or push the fix and run again with `bump=exact` and the same version. `prepare` makes no new commit when the files already hold that version.
- `prepare` fails on push: `main` moved during the checks. Run again.
- `release` fails after the tag was created: delete the release and the tag on GitHub, then re-run the job. It refuses to publish onto an existing tag.

The bump commit is pushed with the workflow's own token, so it does not start the `ci` workflow. If `main` gets a ruleset that requires pull requests or status checks, that push is rejected; the workflow then needs a GitHub App token that is on the ruleset's bypass list.

## Version files

The version lives in `src-tauri/Cargo.toml` (Tauri reads it from there), `Cargo.lock`, `package.json` and `package-lock.json`.

```sh
scripts/check-version.sh            # fails if they disagree; part of ci-checks
scripts/bump-version.sh patch       # or minor, major, X.Y.Z; edits the files, no commit
```

## Windows signing

Windows packages are signed with Azure Artifact Signing when the repository variable `AZURE_SIGNING_ACCOUNT` is set. Otherwise they are built unsigned and the run shows a warning. Once signing works, set the repository variable `REQUIRE_SIGNING` to `true`: a release then fails instead of shipping unsigned.

The Windows job compiles first with no Azure access. It then logs in to Azure with GitHub OIDC (`azure/login`, no client secret), runs `tauri bundle` with a `signCommand` that calls `signtool` from the Windows SDK with Microsoft's Artifact Signing dlib (NuGet package `Microsoft.ArtifactSigning.Client`), and logs out and deletes the Azure CLI token cache right after, even if bundling failed. The dlib only uses the Azure CLI login; every other credential type is excluded in its metadata file. It signs the app executable and the NSIS installer and uninstaller, then the portable executable. The job then fails unless the executable and the installer have a valid signature. The dlib is downloaded fresh on every run, never from a cache, with a pinned version and SHA-256 (`scripts/release/windows-sign-setup.ps1`). Local builds are never signed.

Only the `build-windows` jobs may request an OIDC token (`id-token: write`); `build-other` has no OIDC permission. GitHub cannot give a permission to one matrix leg only, so the Windows and the other builds are separate jobs that call the same `build.yml`. `build.yml` declares no permissions and gets those of the calling job. Azure accepts only a token from the `release` environment, which only the signed Windows build gets. `build-windows` calls `build.yml` with `secrets: inherit`, because a called workflow sees only the secrets its caller passes. `build.yml` sets the `release` environment on the signed Windows job, so only that job gets the environment's secrets. `build-other` passes no secrets.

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

## Verify a download

Every package has a build attestation that proves it was built by the release workflow on `main`:

```sh
gh attestation verify adomap-linux-x64.deb -R <owner>/adomap \
  --signer-workflow <owner>/adomap/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

`-R` alone accepts an attestation from any workflow and branch of the repository.
