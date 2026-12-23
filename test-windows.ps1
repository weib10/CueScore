# -PdfReaderPython: the PDF reader's own Python (windows/pdf-reader-requirements.lock), when -Python lacks its packages
param([string]$Python = 'python', [string]$PdfReaderPython = '')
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
    if ($PdfReaderPython) {
        Invoke-Checked $PdfReaderPython @('-B','-m','unittest','discover','-s','workbench/player-spike/backend','-p','test_vector_read.py')
    }
    $env:CUESCORE_ADAPTER_SOURCE = Join-Path $PSScriptRoot 'windows'
    Invoke-Checked $Python @('-B','windows/test_review_regressions.py')
    Invoke-Checked $Python @('-B','windows/test_windows_native.py')
    if ([Environment]::UserInteractive) {  # it opens the status window for a moment
        Invoke-Checked 'powershell' @('-NoProfile','-ExecutionPolicy','Bypass','-File','windows/test_tray.ps1')
    }
    Push-Location 'workbench/player-spike/site'
    try {
        Invoke-Checked 'node' @('--experimental-vm-modules','--test','tests/*.test.mjs')
        Invoke-Checked '.\node_modules\.bin\tsc.cmd' @('--noEmit')
        Invoke-Checked '.\node_modules\.bin\eslint.cmd' @('.','--ignore-pattern','dist','--ignore-pattern','public')
    } finally { Pop-Location }
} finally { Pop-Location }
