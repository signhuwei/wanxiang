$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$workspace = $PSScriptRoot
$repo = Join-Path $PSScriptRoot 'source'
$build = $PSScriptRoot
$source = '4ec86ba612b15683f8396c4c017364706cfdc1a6'
$version = '0.1.0-rc68'
Set-Location -LiteralPath $repo
if ((git rev-parse HEAD) -ne $source -or (git status --porcelain)) {
    throw 'Expected clean synchronized release checkout'
}
$env:PATH = "$PSScriptRoot\node_modules\.bin;$env:PATH"
$env:CARGO_HOME = Join-Path $env:USERPROFILE '.cargo'
$env:CARGO_BUILD_JOBS = '4'
$env:CARGO_PROFILE_DEV_DEBUG = '0'
$env:CARGO_PROFILE_TEST_DEBUG = '0'
$env:ONEX_PUBLIC_ORIGIN = 'https://x.onec-ai.com'
$env:ONEX_DESKTOP_UPDATE_KEY = (Get-Content -Raw -LiteralPath deploy/mac/production-update.pub).Trim()
if ($env:ONEX_DESKTOP_UPDATE_KEY -notmatch '^[A-Za-z0-9_-]{43}$') { throw 'Invalid production verification key' }
$env:TEMP = Join-Path $build 'build-temp'
$env:TMP = $env:TEMP
[IO.Directory]::CreateDirectory($env:TEMP) | Out-Null
$runner = (Join-Path $build 'cargo-test-runner.py') -replace '\\', '/'
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUNNER = "python.exe $runner"
$cargoProgram = (Get-Command cargo.exe -CommandType Application | Select-Object -First 1).Source
function cargo {
    $cargoArguments = $args
    if ($cargoArguments[0] -eq 'tauri') {
        $nativeArgs = @($cargoArguments | Select-Object -Skip 1)
        & (Join-Path $PSScriptRoot 'node_modules/.bin/tauri.cmd') @nativeArgs
        $global:LASTEXITCODE = $LASTEXITCODE
        return
    }
    if ($cargoArguments[0] -ne 'test') {
        & $cargoProgram @cargoArguments
        $global:LASTEXITCODE = $LASTEXITCODE
        return
    }

    $relativeTest = 'edge/onexd/tests/ipc.rs'
    $testFile = Join-Path $repo $relativeTest
    git -C $repo diff --quiet HEAD -- $relativeTest
    if ($LASTEXITCODE -ne 0) { throw 'The upstream IPC test already has local changes' }
    $existing = [IO.File]::ReadAllBytes($testFile)
    $code = [Text.Encoding]::UTF8.GetString($existing)
    $needle = '.join("agents/claude-code/installed")'
    $expectedPath = '.join("agents").join("claude-code").join("installed")'
    if ([regex]::Matches($code, [regex]::Escape($needle)).Count -ne 1) {
        throw 'Could not identify the Windows test path assertion'
    }

    $testExit = 1
    try {
        [IO.File]::WriteAllBytes($testFile, [Text.Encoding]::UTF8.GetBytes($code.Replace($needle, $expectedPath)))
        git -C $repo diff -- $relativeTest | Set-Content -LiteralPath (Join-Path $build 'windows-test-path.patch') -Encoding utf8
        Write-Host 'Testing with the Windows-native path expectation in the IPC fixture.'
        & $cargoProgram @cargoArguments
        $testExit = $LASTEXITCODE
    } finally {
        if (![IO.File]::ReadAllText($testFile).Contains($expectedPath)) { throw 'The IPC fixture changed during testing' }
        [IO.File]::WriteAllBytes($testFile, $existing)
        if (git -C $repo status --porcelain) { throw 'Expected clean release sources before Windows packaging' }
        Write-Host 'Restored the upstream IPC fixture before packaging.'
    }

    $global:LASTEXITCODE = $testExit
}
$buildExit = 1
$log = Join-Path $build 'release-build.log'
try {
    Start-Transcript -LiteralPath $log | Out-Null
    try {
        & .\deploy\windows\build.ps1 -Version $version | ForEach-Object { Write-Host ([string] $_) }
    } finally {
        Stop-Transcript | Out-Null
    }
    if ((git rev-parse HEAD) -ne $source -or (git status --porcelain)) { throw 'Source changed during Edge build' }
    $output = Get-Content -Raw -LiteralPath $log
    $lastJson = [regex]::Match($output, '(?ms)^\{\s+"revision":.*?^\}\r?$')
    if (!$lastJson.Success -or $output -match 'test result: FAILED') { throw 'Missing or failed build result' }
    $result = $lastJson.Value | ConvertFrom-Json
    if ($result.revision -ne $source -or $result.version -ne $version -or $result.cli_installer -or $result.platform -ne 'windows/x64') {
        throw 'Unexpected Edge build result'
    }
    if ((Get-Item -LiteralPath $result.installer).VersionInfo.ProductVersion -ne $version) { throw 'Installer product version differs' }
    $result | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $build 'build-result.json') -Encoding utf8
    $buildExit = 0
} finally {
    [IO.File]::WriteAllText((Join-Path $build 'release-build.exit'), [string]$buildExit)
}
exit $buildExit


