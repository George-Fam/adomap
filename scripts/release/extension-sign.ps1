# Release workflow, `sign-extension` job: signs the web extension package (.vsix) with Azure Artifact Signing,
# using Microsoft's `sign` CLI (OPC signing; signtool cannot sign a .vsix). The CLI is Windows-only.
# Usage:
#   extension-sign.ps1 setup         fetches the pinned CLI. Needs no Azure access. Exports SIGN_CLI and SIGN_DOTNET.
#   extension-sign.ps1 sign <file>   signs <file> in place with the Azure CLI session of `azure/login`,
#                                    then checks that it holds an OPC signature.
# Env: ENDPOINT, ACCOUNT, PROFILE (repository variables), RUNNER_TEMP, GITHUB_ENV, GITHUB_SERVER_URL, GITHUB_REPOSITORY.
param(
  [Parameter(Mandatory)][ValidateSet('setup', 'sign')][string]$Step,
  [string]$File
)
$ErrorActionPreference = 'Stop'

# Same rules as windows-sign-setup.ps1.
if ($env:ENDPOINT -cnotmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$') { throw 'AZURE_SIGNING_ENDPOINT is not a codesigning.azure.net URL.' }
if ($env:ACCOUNT -cnotmatch '^[A-Za-z0-9-]+$') { throw 'AZURE_SIGNING_ACCOUNT has unexpected characters.' }
if ($env:PROFILE -cnotmatch '^[A-Za-z0-9-]+$') { throw 'AZURE_SIGNING_PROFILE has unexpected characters.' }

if ($Step -eq 'setup') {
  # Downloaded fresh on every run, never from a cache: it runs with the Azure session in reach.
  # To update: pick the version on nuget.org, download it, put its SHA-256 here.
  $id = 'sign'
  $version = '0.9.1-beta.26552.4'
  $sha256 = 'ff94cebb00cc12abb8cf1eb6e347e58f8e60626a6dd84b73059ef10ba6156059'

  $root = Join-Path $env:RUNNER_TEMP 'sign-cli'
  if (Test-Path $root) { Remove-Item -Recurse -Force $root }
  New-Item -ItemType Directory -Force $root | Out-Null
  $pkg = Join-Path $root 'sign.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://api.nuget.org/v3-flatcontainer/$id/$version/$id.$version.nupkg" -OutFile $pkg
  $hash = (Get-FileHash -Algorithm SHA256 $pkg).Hash.ToLowerInvariant()
  if ($hash -ne $sha256) { throw "The sign CLI package has SHA-256 $hash, expected $sha256." }
  Expand-Archive -Path $pkg -DestinationPath (Join-Path $root 'pkg')
  # The net8.0 build rolls forward to any later runtime. Run with `dotnet`, not installed as a tool:
  # nothing else is fetched.
  $cli = Join-Path $root 'pkg/tools/net8.0/any/sign.dll'
  if (-not (Test-Path $cli)) { throw 'sign.dll (net8.0) not found in the package.' }
  $runtimes = Get-ChildItem (Join-Path $env:ProgramFiles 'dotnet\shared\Microsoft.NETCore.App') -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(\d+)\.' -and [int]$Matches[1] -ge 8 }
  if (-not $runtimes) { throw 'The sign CLI needs the .NET 8 (or later) x64 runtime, which is not installed.' }
  # The machine-wide dotnet whose runtimes were checked above, not whatever is first on PATH.
  $dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
  if (-not (Test-Path $dotnet)) { throw "$dotnet not found." }
  "SIGN_CLI=$cli" >> $env:GITHUB_ENV
  "SIGN_DOTNET=$dotnet" >> $env:GITHUB_ENV
  exit 0
}

if (-not $File -or -not (Test-Path $File)) { throw 'Usage: extension-sign.ps1 sign <file>' }
if (-not $env:SIGN_CLI -or -not $env:SIGN_DOTNET) { throw 'SIGN_CLI or SIGN_DOTNET is not set. Run the setup step first.' }

# Only the Azure CLI credential: nothing else on the runner is tried.
& $env:SIGN_DOTNET $env:SIGN_CLI code artifact-signing `
  --artifact-signing-endpoint $env:ENDPOINT `
  --artifact-signing-account $env:ACCOUNT `
  --artifact-signing-certificate-profile $env:PROFILE `
  --azure-credential-type azure-cli `
  --file-digest sha256 `
  --timestamp-url 'http://timestamp.acs.microsoft.com' `
  --timestamp-digest sha256 `
  --description 'adomap' `
  --description-url "$env:GITHUB_SERVER_URL/$env:GITHUB_REPOSITORY" `
  --verbosity warning `
  $File
if ($LASTEXITCODE -ne 0) { throw "The sign CLI failed on $File (exit code $LASTEXITCODE)." }

# A signed OPC package holds an XML signature part. This checks that one is there, not that it validates.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path $File))
try {
  $signed = @($zip.Entries | Where-Object { $_.FullName -like 'package/services/digital-signature/xml-signature/*' }).Count -gt 0
} finally {
  $zip.Dispose()
}
if (-not $signed) { throw "$File holds no OPC signature after signing." }
