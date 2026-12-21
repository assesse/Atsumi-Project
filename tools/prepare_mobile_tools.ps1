param([switch]$VerifyOnly, [switch]$ReturnManifest)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'package_manifest.ps1')
$root = Split-Path -Parent $PSScriptRoot
$service = Join-Path $root 'mobile-library/pc'
$package = Join-Path $root '.runtime/mobile-tools'
$expected = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'mobile_service_manifest.json') -Raw | ConvertFrom-Json
$manifest = New-AtsumiPackageManifest $expected.files
Assert-AtsumiPackagePath $package -AllowMissing
if (-not (Test-Path -LiteralPath $package)) {
  if ($VerifyOnly) { throw 'Missing mobile service package. Release verification never installs dependencies.' }
  Assert-AtsumiPackagePath $service
  if (-not (Test-Path -LiteralPath (Join-Path $service 'node_modules'))) {
    & npm.cmd ci --prefix $service --ignore-scripts --no-audit --no-fund | Out-Host
    if ($LASTEXITCODE) { throw 'Could not prepare locked mobile service dependencies.' }
  }
  & node (Join-Path $PSScriptRoot 'prepare_mobile_service.mjs') | Out-Host
  if ($LASTEXITCODE) { throw 'Could not bundle mobile service.' }
}
Assert-AtsumiPackageTree $package $manifest
if ($ReturnManifest) { return [pscustomobject]@{package=$package;manifest=$manifest} }
