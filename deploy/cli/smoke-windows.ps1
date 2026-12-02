#Requires -Version 5.1
param([Parameter(Mandatory)][string]$Installer, [Parameter(Mandatory)][string]$Version)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('onex-cli-smoke-' + [Guid]::NewGuid().ToString('N'))
$install = Join-Path $root 'install path'
$previousHome = $env:ONEX_HOME
$previousServer = $env:ONEX_SERVER
$previousPort = $env:ONEX_ROUTER_PORT
$env:ONEX_HOME = Join-Path $root 'state'
$env:ONEX_SERVER = $null
$env:ONEX_ROUTER_PORT = $null
$daemon = $null
try {
    & $Installer -InstallDir $install
    & $Installer -InstallDir $install
    $bin = Join-Path $install ('versions/' + $Version)
    $cli = Join-Path $bin 'onex.exe'
    [void][IO.Directory]::CreateDirectory((Join-Path $env:ONEX_HOME 'logs'))
    $daemon = Start-Process -FilePath (Join-Path $bin 'onexd.exe') -PassThru -NoNewWindow
    # Keep the native process handle so PowerShell can read the exit code after it exits.
    $null = $daemon.Handle
    $status = $null
    for ($i = 0; $i -lt 30; $i++) {
        if ($daemon.HasExited) { throw 'onexd exited before IPC was ready.' }
        if (Test-Path -LiteralPath (Join-Path $env:ONEX_HOME 'router.addr')) {
            $status = (& $cli status) | ConvertFrom-Json
            break
        }
        Start-Sleep -Milliseconds 200
    }
    if (!$status.ok -or $status.version -cne $Version -or $status.logged_in) { throw 'Unexpected local status.' }
    & $cli shutdown
    if ($LASTEXITCODE -ne 0 -or !$daemon.WaitForExit(5000) -or $daemon.ExitCode -ne 0) { throw 'Daemon shutdown failed.' }
    Write-Output "Windows installation, repeated install, offline IPC and shutdown passed: $Version"
} finally {
    if ($daemon -and !$daemon.HasExited) { $daemon.Kill(); [void]$daemon.WaitForExit(5000) }
    $env:ONEX_HOME = $previousHome
    $env:ONEX_SERVER = $previousServer
    $env:ONEX_ROUTER_PORT = $previousPort
}
