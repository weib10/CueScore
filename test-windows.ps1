param([string]$Python = 'python')
$ErrorActionPreference = 'Stop'
$env:PYTHONUTF8 = '1'
$env:PYTHONDONTWRITEBYTECODE = '1'
function Invoke-Checked {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Check failed: $Program $Arguments" }
}
Push-Location $PSScriptRoot
try {
    Copy-Item -LiteralPath 'workbench/player-spike/backend/server.py' -Destination 'windows/server.py'
    Invoke-Checked $Python @('-B','-m','unittest','discover','-s','workbench/player-spike/backend','-p','test_*.py')
    $env:CUESCORE_ADAPTER_SOURCE = Join-Path $PSScriptRoot 'windows'
    Invoke-Checked $Python @('-B','windows/test_review_regressions.py')
    Invoke-Checked $Python @('-B','windows/test_windows_native.py')
    Push-Location 'workbench/player-spike/site'
    try {
        $env:WRANGLER_LOG_PATH = '.wrangler/wrangler.log'
        Invoke-Checked '.\node_modules\.bin\vinext.cmd' @('build')
        Invoke-Checked 'node' @('--experimental-vm-modules','--test','tests/*.test.mjs')
        Invoke-Checked '.\node_modules\.bin\tsc.cmd' @('--noEmit')
        Invoke-Checked '.\node_modules\.bin\eslint.cmd' @('.','--ignore-pattern','dist','--ignore-pattern','.next','--ignore-pattern','public')
    } finally { Pop-Location }
} finally { Pop-Location }
