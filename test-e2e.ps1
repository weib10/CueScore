param(
    [string]$Python = 'python',
    [string]$WorkDir = '',
    [string]$Project = '',
    [string]$Grep = '',
    [int]$Workers = 0
)
# Browser end-to-end tests against the real packaged player.
# Builds a release with build-windows.py into a temporary directory, writes a
# synthetic library next to it, starts that release's run-windows.py on a free
# 127.0.0.1 port and runs Playwright (workbench/player-spike/site/e2e).
# The server is stopped and the temporary directory removed whether or not the
# tests pass. Not part of test-windows.ps1: CI has no browsers.
# Only some Playwright projects: -Project 'chromium-desktop,webkit-phone'
# Browsers at once: -Workers 4 (Playwright's own default is half the logical processors)
$ErrorActionPreference = 'Stop'
$env:PYTHONUTF8 = '1'
$env:PYTHONDONTWRITEBYTECODE = '1'

function Invoke-Checked {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Check failed: $Program $Arguments" }
}

function Get-FreeLoopbackPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return $listener.LocalEndpoint.Port } finally { $listener.Stop() }
}

function Test-Health {
    param([string]$Url)
    try {
        $request = [System.Net.HttpWebRequest]::Create($Url)
        $request.Proxy = $null
        $request.Timeout = 2000
        $response = $request.GetResponse()
        try { return [int]$response.StatusCode -eq 200 } finally { $response.Close() }
    } catch {
        return $false
    }
}

function Stop-ProcessTree {
    param([int]$ProcessId)
    # A venv python.exe is a launcher that starts the real interpreter as a child.
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId" -ErrorAction SilentlyContinue)
    foreach ($child in $children) { Stop-ProcessTree -ProcessId $child.ProcessId }
    try { Stop-Process -Id $ProcessId -Force -ErrorAction Stop } catch { }
}

# build-windows.py rewrites these tracked files; their bytes are put back afterwards.
$rewritten = @('DEPLOYMENT.json', 'windows/build-info.json', 'windows/server.py')
$saved = @{}
$savedEnv = @{}
$server = $null
$exitCode = 1
$created = $false

if (-not $WorkDir) {
    $WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ('cuescore-e2e-' + [System.Guid]::NewGuid().ToString('N').Substring(0, 12))
}
$WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
if (Test-Path -LiteralPath $WorkDir) { throw "Work directory already exists: $WorkDir" }

Push-Location $PSScriptRoot
try {
    foreach ($name in $rewritten) { $saved[$name] = [System.IO.File]::ReadAllBytes((Join-Path $PSScriptRoot $name)) }
    New-Item -ItemType Directory -Path $WorkDir | Out-Null
    $created = $true
    $release = Join-Path $WorkDir 'release'
    $songs = Join-Path $WorkDir 'songs.json'

    Invoke-Checked $Python @('-B', 'build-windows.py', '--output', $release)
    Invoke-Checked $Python @('-B', 'workbench/player-spike/fixtures/make_e2e_library.py', (Join-Path $release 'library'), '--summary', $songs)

    $port = Get-FreeLoopbackPort
    $baseUrl = "http://127.0.0.1:$port"
    foreach ($name in @('CLARINET_HOST', 'CLARINET_PORT', 'CUESCORE_E2E_BASE_URL', 'CUESCORE_E2E_SONGS')) {
        $savedEnv[$name] = [System.Environment]::GetEnvironmentVariable($name, 'Process')
    }
    $env:CLARINET_HOST = '127.0.0.1'
    $env:CLARINET_PORT = "$port"
    $server = Start-Process -FilePath $Python -ArgumentList @('-B', ('"' + (Join-Path $release 'run-windows.py') + '"')) `
        -WorkingDirectory $release -NoNewWindow -PassThru `
        -RedirectStandardOutput (Join-Path $WorkDir 'server.out.log') -RedirectStandardError (Join-Path $WorkDir 'server.err.log')
    $deadline = (Get-Date).AddSeconds(60)
    while (-not (Test-Health "$baseUrl/api/health")) {
        if ($server.HasExited) { throw "Server exited early; see $WorkDir\server.err.log" }
        if ((Get-Date) -gt $deadline) { throw "Server did not answer $baseUrl/api/health within 60 s" }
        Start-Sleep -Milliseconds 250
    }
    Write-Host "Server ready at $baseUrl"

    $env:CUESCORE_E2E_BASE_URL = $baseUrl
    $env:CUESCORE_E2E_SONGS = $songs
    Push-Location 'workbench/player-spike/site'
    try {
        $arguments = @('test') + @($Project -split ',' | Where-Object { $_ } | ForEach-Object { '--project=' + $_.Trim() })
        if ($Grep) { $arguments += @('--grep', $Grep) }
        if ($Workers) { $arguments += "--workers=$Workers" }
        & '.\node_modules\.bin\playwright.cmd' @arguments
        $exitCode = $LASTEXITCODE
    } finally { Pop-Location }
} finally {
    if ($server) {
        Stop-ProcessTree -ProcessId $server.Id
        [void]$server.WaitForExit(15000)
        if ($exitCode -ne 0 -and (Test-Path -LiteralPath (Join-Path $WorkDir 'server.err.log'))) {
            Write-Host '--- server.err.log (last 40 lines) ---'
            Get-Content -LiteralPath (Join-Path $WorkDir 'server.err.log') -Tail 40 | Write-Host
        }
        # The request log: a write the server refused or failed is often why a change a test made never showed.
        $requestLog = Join-Path $WorkDir 'server.out.log'
        if ($exitCode -ne 0 -and (Test-Path -LiteralPath $requestLog)) {
            Write-Host '--- server.out.log: writes answered 4xx or 5xx (last 40) ---'
            Select-String -LiteralPath $requestLog -Pattern '"(POST|PUT|DELETE) [^"]*" [45]\d\d ' |
                Select-Object -Last 40 | ForEach-Object { Write-Host $_.Line }
        }
    }
    foreach ($name in $savedEnv.Keys) { [System.Environment]::SetEnvironmentVariable($name, $savedEnv[$name], 'Process') }
    foreach ($name in $saved.Keys) {
        $path = Join-Path $PSScriptRoot $name
        $current = if (Test-Path -LiteralPath $path) { [System.IO.File]::ReadAllBytes($path) } else { $null }
        if ($null -eq $current -or [System.Convert]::ToBase64String($current) -ne [System.Convert]::ToBase64String($saved[$name])) {
            [System.IO.File]::WriteAllBytes($path, $saved[$name])
        }
    }
    if ($created) {
        for ($attempt = 1; $attempt -le 10 -and (Test-Path -LiteralPath $WorkDir); $attempt++) {
            try { Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 500 }
        }
        if (Test-Path -LiteralPath $WorkDir) { Write-Warning "Could not remove $WorkDir" }
    }
    Pop-Location
}
exit $exitCode
