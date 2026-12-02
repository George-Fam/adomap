# Release workflow, Windows `build` job: installs the signing tool and writes the Tauri
# config that makes `tauri bundle` sign. Exports SIGNTOOL_PATH, SIGN_CONFIG and SIGN_*.
# Env: ENDPOINT, ACCOUNT, PROFILE (repository variables), RUNNER_TEMP, GITHUB_ENV.
$ErrorActionPreference = 'Stop'

# These values end up in a command line that NSIS passes to a shell.
if ($env:ENDPOINT -cnotmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$') { throw 'AZURE_SIGNING_ENDPOINT is not a codesigning.azure.net URL.' }
if ($env:ACCOUNT -cnotmatch '^[A-Za-z0-9-]+$') { throw 'AZURE_SIGNING_ACCOUNT has unexpected characters.' }
if ($env:PROFILE -cnotmatch '^[A-Za-z0-9-]+$') { throw 'AZURE_SIGNING_PROFILE has unexpected characters.' }

# Installed fresh on every run, never from a cache: this binary receives the credentials.
$root = Join-Path $env:RUNNER_TEMP 'signing-tool'
cargo install artifact-signing-cli --version 0.12.0 --locked --force --root $root
if ($LASTEXITCODE -ne 0) { throw 'cargo install failed' }
$tool = Join-Path $root 'bin\artifact-signing-cli.exe'
if ($tool -match '\s') { throw 'The signing tool path contains a space.' }

$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe' |
  Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1
if (-not $signtool) { throw 'signtool.exe not found' }
"SIGNTOOL_PATH=$($signtool.FullName)" >> $env:GITHUB_ENV

# Holds no secret: the tool reads the credentials from the environment.
$conf = @{ bundle = @{ windows = @{
  signCommand = "$tool -e $env:ENDPOINT -a $env:ACCOUNT -c $env:PROFILE -d adomap %1"
} } }
$path = Join-Path $env:RUNNER_TEMP 'tauri.sign.conf.json'
$conf | ConvertTo-Json -Depth 5 | Set-Content -Path $path -Encoding utf8
"SIGN_CONFIG=$path" >> $env:GITHUB_ENV

# For signing the portable executable directly, after bundling.
"SIGN_TOOL=$tool" >> $env:GITHUB_ENV
"SIGN_ENDPOINT=$env:ENDPOINT" >> $env:GITHUB_ENV
"SIGN_ACCOUNT=$env:ACCOUNT" >> $env:GITHUB_ENV
"SIGN_PROFILE=$env:PROFILE" >> $env:GITHUB_ENV
