# Release workflow, `build-windows` jobs (steps in build.yml): fetches Microsoft's Artifact Signing dlib and writes
# the metadata file and the Tauri config that make `tauri bundle` sign with signtool.
# Needs no Azure access: signtool authenticates later through the Azure CLI session of `azure/login`.
# Exports SIGN_CONFIG.
# Env: ENDPOINT, ACCOUNT, PROFILE (repository variables), RUNNER_TEMP, GITHUB_ENV.
$ErrorActionPreference = 'Stop'

# The uninstaller signing command ends up in a command line that NSIS passes to a shell.
if ($env:ENDPOINT -cnotmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$') { throw 'AZURE_SIGNING_ENDPOINT is not a codesigning.azure.net URL.' }
if ($env:ACCOUNT -cnotmatch '^[A-Za-z0-9-]+$') { throw 'AZURE_SIGNING_ACCOUNT has unexpected characters.' }
if ($env:PROFILE -cnotmatch '^[A-Za-z0-9-]+$') { throw 'AZURE_SIGNING_PROFILE has unexpected characters.' }

# Downloaded fresh on every run, never from a cache: signtool loads this code with the Azure session in reach.
# To update: pick the version on nuget.org, download it, put its SHA-256 here.
$dlibId = 'microsoft.artifactsigning.client'
$dlibVersion = '1.0.146'
$dlibSha256 = '7761e5d8f31e54b764da21d33cd8b0a2940e1b05526c7dfcb5e94b0431426f70'

$root = Join-Path $env:RUNNER_TEMP 'artifact-signing'
if (Test-Path $root) { Remove-Item -Recurse -Force $root }
New-Item -ItemType Directory -Force $root | Out-Null
$pkg = Join-Path $root 'dlib.zip'
Invoke-WebRequest -UseBasicParsing -Uri "https://api.nuget.org/v3-flatcontainer/$dlibId/$dlibVersion/$dlibId.$dlibVersion.nupkg" -OutFile $pkg
$hash = (Get-FileHash -Algorithm SHA256 $pkg).Hash.ToLowerInvariant()
if ($hash -ne $dlibSha256) { throw "The signing dlib package has SHA-256 $hash, expected $dlibSha256." }
Expand-Archive -Path $pkg -DestinationPath (Join-Path $root 'pkg')
$dlib = Join-Path $root 'pkg\bin\x64\Azure.CodeSigning.Dlib.dll'
if (-not (Test-Path $dlib)) { throw 'Azure.CodeSigning.Dlib.dll (x64) not found in the package.' }

# The dlib runs on .NET 8 or later (x64), loaded from the machine-wide install.
$runtimes = Get-ChildItem (Join-Path $env:ProgramFiles 'dotnet\shared\Microsoft.NETCore.App') -Directory -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -match '^(\d+)\.' -and [int]$Matches[1] -ge 8 }
if (-not $runtimes) { throw 'The signing dlib needs the .NET 8 (or later) x64 runtime, which is not installed.' }

# x64 signtool to match the x64 dlib.
$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' |
  Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
if (-not $signtool) { throw 'signtool.exe not found' }

# Holds no secret. Only the Azure CLI credential is allowed, so nothing else on the runner is tried.
$metadata = [ordered]@{
  Endpoint = $env:ENDPOINT
  CodeSigningAccountName = $env:ACCOUNT
  CertificateProfileName = $env:PROFILE
  ExcludeCredentials = @(
    'EnvironmentCredential',
    'ManagedIdentityCredential',
    'WorkloadIdentityCredential',
    'SharedTokenCacheCredential',
    'VisualStudioCredential',
    'VisualStudioCodeCredential',
    'AzurePowerShellCredential',
    'AzureDeveloperCliCredential',
    'InteractiveBrowserCredential'
  )
}
$metadataPath = Join-Path $root 'metadata.json'
$metadata | ConvertTo-Json -Depth 5 | Set-Content -Path $metadataPath -Encoding utf8

# Object form: the signtool path contains spaces. windows-sign-file.ps1 runs the same command.
$conf = @{ bundle = @{ windows = @{ signCommand = @{
  cmd = $signtool.FullName
  args = @(
    'sign', '/v', '/fd', 'SHA256', '/tr', 'http://timestamp.acs.microsoft.com', '/td', 'SHA256',
    '/d', 'adomap', '/dlib', $dlib, '/dmdf', $metadataPath, '%1'
  )
} } } }
$path = Join-Path $env:RUNNER_TEMP 'tauri.sign.conf.json'
$conf | ConvertTo-Json -Depth 6 | Set-Content -Path $path -Encoding utf8
"SIGN_CONFIG=$path" >> $env:GITHUB_ENV
