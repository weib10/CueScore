# Exercise the actual status controls and polling logic with synthetic responses.
$ErrorActionPreference = 'Stop'
$source = [System.IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tray-windows.ps1')).Replace("`r`n", "`n")  # Git may have checked it out with CRLF
$prefix = $source.Substring(0, $source.IndexOf("try {`n    `$timer.Start()"))
if (-not $prefix) { throw 'Tray entry point not found' }
$prefix = $prefix.Replace('$notify.Visible = $true', '$notify.Visible = $false')
Invoke-Expression $prefix
function Assert-Status($expected) {
    if (-not $label.Text.StartsWith($expected)) { throw "Expected $expected; actual $($label.Text)" }
}
function Test-Response($json, $expected) {
    $script:client = [System.Net.WebClient]::new()
    $script:request = [System.Threading.Tasks.Task]::FromResult([string]$json)
    Invoke-PlayerCheck
    Assert-Status $expected
    if ($null -ne $script:request -or $null -ne $script:client) { throw 'Request not cleaned up' }
}
try {
    Test-Response '{"ok":true,"authorized":true,"recognizerReady":true,"appVersion":"synthetic-test"}' '正常運作'
    if (-not $label.Text.Contains('synthetic-test')) { throw 'Missing version' }
    Test-Response '{"ok":true,"authorized":true,"recognizerReady":false}' '需要注意'
    Test-Response '{}' '需要注意'
    Test-Response 'invalid-json' '無法連線'
    $script:client = [System.Net.WebClient]::new()
    $pending = [System.Threading.Tasks.TaskCompletionSource[string]]::new()
    $script:request = $pending.Task
    $script:requestStarted = [datetime]::Now.AddSeconds(-4)
    Invoke-PlayerCheck
    Assert-Status '連線逾時'
    $form.Show(); $form.Close()
    if ($form.IsDisposed -or $form.Visible) { throw 'Closing the window must hide it' }
    'PASS: healthy, warning, malformed response, timeout, close-to-tray'
} finally {
    $script:exiting = $true
    $timer.Dispose(); $notify.Dispose(); $menu.Dispose(); $form.Dispose()
    foreach ($icon in $icons.Values) { $icon.Dispose() }
    $mutex.ReleaseMutex(); $mutex.Dispose()
}
