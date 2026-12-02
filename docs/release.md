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

1. `check`: runs `scripts/ci-checks.sh`.
2. `prepare`: computes the version, fails if it is lower than the current one or if tag `vX.Y.Z` exists, runs `scripts/bump-version.sh`, checks that only the version lines changed, commits `chore(release): vX.Y.Z` and pushes it to `main`.
3. `build`: five jobs build that commit and upload the packages as workflow artifacts.
4. `attest`: creates the build attestation for the 11 packages.
5. `release`: only if everything before passed. Checks that exactly the 11 expected files are there, then creates tag `vX.Y.Z` on the bump commit and publishes the release with generated notes.

Jobs that run dependency code (`check`, `build`) have a read-only token and cannot attest. Jobs that can push, attest or publish (`prepare`, `attest`, `release`) run no dependency code. Keep it that way when changing the workflow.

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

The Windows job compiles first with no credentials, then runs `tauri bundle` with a `signCommand` that calls `artifact-signing-cli`. Only that step sees the Azure credentials. It signs the app executable and the NSIS installer and uninstaller. The job then fails unless the executable and the installer have a valid signature. The tool is installed fresh on every run, never from a cache. Local builds are never signed.

One-time setup, in this order:

1. Azure: a pay-as-you-go subscription (free, trial and sponsored subscriptions are not accepted). For an individual, the billing account type must be Individual and the legal name and address must match a government ID. Check the current price and the countries accepted for identity validation first.
2. Register the `Microsoft.CodeSigning` resource provider and create an Artifact Signing account. Billing starts here.
3. Complete identity validation. It can take from 1 to 30 business days.
4. Create a Public Trust certificate profile.
5. Create an app registration with a client secret. Give it the role "Artifact Signing Certificate Profile Signer" on the certificate profile, and no other role.
6. GitHub, Settings -> Environments: create `release` with the secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`. Under "Deployment branches and tags" choose "Selected branches and tags" and add `main` ("Protected branches only" allows every branch while none is protected). Do not add these as repository secrets: every build job, on any branch, would get them.
7. GitHub, Settings -> Variables: `AZURE_SIGNING_ENDPOINT` (for example `https://eus.codesigning.azure.net`), `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`. The workflow rejects values with anything but letters, digits and hyphens.

The client secret expires; renew it in Azure and update the GitHub secret before it does.

## Verify a download

Every package has a build attestation that proves it was built by the release workflow on `main`:

```sh
gh attestation verify adomap-linux-x64.deb -R <owner>/adomap \
  --signer-workflow <owner>/adomap/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

`-R` alone accepts an attestation from any workflow and branch of the repository.
