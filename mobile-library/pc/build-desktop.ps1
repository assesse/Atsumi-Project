$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$runtime = Join-Path $root '.runtime/mobile-desktop'
$web = Join-Path $runtime 'web'
$previousConfig = $env:TAURI_CONFIG
$previousIncremental = $env:CARGO_INCREMENTAL
Push-Location $root
try {
    [void][IO.Directory]::CreateDirectory($runtime)
    & (Join-Path $root 'node_modules/.bin/vite.cmd') build --outDir $web
    if ($LASTEXITCODE) { throw 'PC 화면 빌드 실패' }
    $env:TAURI_CONFIG = '{"build":{"devUrl":null,"frontendDist":"../.runtime/mobile-desktop/web"}}'
    $env:CARGO_INCREMENTAL = '0'
    & cargo build --manifest-path src-tauri/Cargo.toml --offline --features tauri/custom-protocol --bin atsumi
    if ($LASTEXITCODE) { throw 'PC 앱 빌드 실패' }
    Copy-Item -LiteralPath (Join-Path $root 'src-tauri/target/debug/atsumi.exe') -Destination (Join-Path $runtime 'atsumi.exe.new') -Force
    [IO.File]::Move((Join-Path $runtime 'atsumi.exe.new'), (Join-Path $runtime 'atsumi.exe'), $true)
} finally {
    $env:TAURI_CONFIG = $previousConfig
    $env:CARGO_INCREMENTAL = $previousIncremental
    Pop-Location
}
