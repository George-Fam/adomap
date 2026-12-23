# Release workflow, `build-windows` jobs (steps in build.yml): checks the signatures when signing is on,
# then makes the portable zip in release-assets/.
# Env: TARGET, ARCH, VERSION, WINDOWS_SIGN (true|false), RUNNER_TEMP.
$ErrorActionPreference = 'Stop'

$exe = "target/$env:TARGET/release/adomap.exe"
# Built from its own crate by build-cli.sh and signed in place by build.yml before `tauri bundle`, so this is
# the signed file the installer holds too (bundled through externalBin, src-tauri/tauri.adomap-cli.conf.json).
$cli = "src-tauri/binaries/adomap-cli-$env:TARGET.exe"
if ($env:WINDOWS_SIGN -eq 'true') {
  foreach ($f in @($exe, $cli, "release-assets/adomap-windows-$env:ARCH-setup.exe")) {
    $status = (Get-AuthenticodeSignature $f).Status
    if ($status -ne 'Valid') { throw "$f is not signed: $status" }
  }
}

$stage = Join-Path $env:RUNNER_TEMP 'portable'
New-Item -ItemType Directory -Force $stage | Out-Null
Copy-Item $exe (Join-Path $stage 'adomap.exe')
Copy-Item $cli (Join-Path $stage 'adomap-cli.exe')
Copy-Item 'dist/THIRD_PARTY_LICENSES.txt' (Join-Path $stage 'THIRD_PARTY_LICENSES.txt')
Copy-Item 'src-tauri/binaries/COPYRIGHT-library.html' (Join-Path $stage 'COPYRIGHT-library.html')
@(
  "adomap $env:VERSION, portable ($env:ARCH)",
  '',
  'Run adomap.exe. Nothing is installed.',
  'adomap-cli.exe prints the app''s data as JSON, for scripts and the MCP package.',
  'Needs the Microsoft Edge WebView2 Runtime, which Windows 10 and 11 normally include.',
  'Settings are still stored in your user profile (AppData) and the token in Windows Credential Manager.'
) | Set-Content -Path (Join-Path $stage 'README.txt') -Encoding utf8
Compress-Archive -Path "$stage/*" -DestinationPath "release-assets/adomap-windows-$env:ARCH-portable.zip"
