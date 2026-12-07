# Release workflow, `build-windows` jobs (steps in build.yml): signs one file with the same command Tauri uses,
# read from the config that windows-sign-setup.ps1 wrote.
# Usage: windows-sign-file.ps1 <file>. Env: SIGN_CONFIG.
param([Parameter(Mandatory)][string]$File)
$ErrorActionPreference = 'Stop'

$sign = (Get-Content -Raw $env:SIGN_CONFIG | ConvertFrom-Json).bundle.windows.signCommand
$signArgs = @($sign.args | ForEach-Object { if ($_ -eq '%1') { $File } else { $_ } })
& $sign.cmd @signArgs
if ($LASTEXITCODE -ne 0) { throw "signtool failed on $File (exit code $LASTEXITCODE)." }
