# Creates the signing key of SmartChef's own F-Droid repository, stores it as
# GitHub Actions secrets and starts the first publication. Run it once.
#
#   -OutDir     where the key and its password are kept (outside the repository)
#   -LocalOnly  only create the key, without touching GitHub
param(
  [string]$OutDir = (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'SmartChef-fdroid-key'),
  [switch]$LocalOnly
)
$ErrorActionPreference = 'Stop'
$repo = 'MGriot/smartchef'
$store = Join-Path $OutDir 'fdroid-repo-keystore.p12'
$passFile = Join-Path $OutDir 'password.txt'

$keytool = Get-ChildItem 'C:\Program Files\Microsoft\jdk-*\bin\keytool.exe' -ErrorAction SilentlyContinue | Select-Object -Last 1 -ExpandProperty FullName
if (-not $keytool) { $keytool = (Get-Command keytool -ErrorAction Stop).Source }

if ((Test-Path $store) -and (Test-Path $passFile)) {
  # A second key would force everyone to remove the repository and add it again.
  Write-Host "Using the key already in $OutDir"
  $env:SC_REPO_PASS = (Get-Content $passFile -Raw).Trim()
} elseif ((Test-Path $store) -or (Test-Path $passFile)) {
  throw "$OutDir holds only half of a key. Restore the missing file, or move the folder away."
} else {
  if (-not $LocalOnly -and ((gh secret list --repo $repo --json name --jq '.[].name') -contains 'FDROID_KEYSTORE_B64')) {
    throw "GitHub already has a repository key, but it is not in $OutDir. Restore it there first."
  }
  New-Item -ItemType Directory -Force $OutDir | Out-Null
  $bytes = [byte[]]::new(24)
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $env:SC_REPO_PASS = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  Set-Content -Path $passFile -Value $env:SC_REPO_PASS
  $ErrorActionPreference = 'Continue'   # keytool reports progress on stderr
  & $keytool -genkeypair -keystore $store -storetype PKCS12 -alias fdroid-repo -keyalg RSA -keysize 4096 -validity 10000 -storepass:env SC_REPO_PASS -keypass:env SC_REPO_PASS -dname 'CN=SmartChef F-Droid repository' 2>$null
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $store)) { throw 'keytool could not create the key.' }
  Write-Host "Key created in $OutDir"
}

if (-not $LocalOnly) {
  $secrets = [ordered]@{
    FDROID_KEYSTORE_B64  = [Convert]::ToBase64String([IO.File]::ReadAllBytes($store))
    FDROID_KEYSTORE_PASS = $env:SC_REPO_PASS
    FDROID_KEY_PASS      = $env:SC_REPO_PASS
  }
  foreach ($name in $secrets.Keys) {
    $secrets[$name] | gh secret set $name --repo $repo
    if ($LASTEXITCODE -ne 0) { throw "Could not save $name on GitHub." }
  }
  gh workflow run fdroid-repo.yml --repo $repo --ref master
  if ($LASTEXITCODE -ne 0) { throw 'The secrets are saved, but the publication did not start.' }
  Write-Host 'Done. The repository will be online in a few minutes:'
  Write-Host 'https://mgriot.github.io/smartchef/fdroid-repo/repo'
}
Remove-Item Env:SC_REPO_PASS
Write-Host "Copy $OutDir somewhere safe, such as a password manager. If the key is lost, everyone has to add the repository again."
