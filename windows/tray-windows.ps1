# Run with Windows PowerShell -STA -WindowStyle Hidden. No extra packages needed.
param([switch]$ShowStatus)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CueScoreTrayNative {
    [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr icon);
}
'@
[System.Windows.Forms.Application]::EnableVisualStyles()
$mutex = [System.Threading.Mutex]::new($false, 'Local\CueScore.Tray')
if (-not $mutex.WaitOne(0)) { $mutex.Dispose(); exit }
$root = $PSScriptRoot
$appName = 'CueScore'
$url = 'http://127.0.0.1:3000'
$openLabel = "開啟 $appName"
$openApp = { Start-Process $url }
$script:request = $null
$script:client = $null
$script:requestStarted = [datetime]::MinValue
$script:nextCheck = [datetime]::MinValue
$script:exiting = $false
$icons = @{}
foreach ($entry in @(@('healthy', '#23854B'), @('warning', '#B87909'), @('offline', '#C43838'))) {
    $bitmap = [System.Drawing.Bitmap]::new(32, 32)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = 'AntiAlias'
    $brush = [System.Drawing.SolidBrush]::new([System.Drawing.ColorTranslator]::FromHtml($entry[1]))
    $font = [System.Drawing.Font]::new('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)
    $graphics.FillEllipse($brush, 1, 1, 30, 30)
    $graphics.DrawString('C', $font, [System.Drawing.Brushes]::White, 4, 0)
    $handle = $bitmap.GetHicon()
    $icons[$entry[0]] = [System.Drawing.Icon]::FromHandle($handle).Clone()
    [void][CueScoreTrayNative]::DestroyIcon($handle)
    $font.Dispose(); $brush.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
}
$form = [System.Windows.Forms.Form]::new()
$form.Text = "$appName — 服務狀態"
$form.ClientSize = [System.Drawing.Size]::new(460, 265)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Icon = $icons.warning
$label = [System.Windows.Forms.Label]::new()
$label.Location = [System.Drawing.Point]::new(22, 20)
$label.Size = [System.Drawing.Size]::new(416, 170)
$label.Font = [System.Drawing.Font]::new('Microsoft JhengHei UI', 11)
$label.Text = '正在檢查服務…'
$form.Controls.Add($label)
$open = [System.Windows.Forms.Button]::new()
$open.Text = $openLabel
$open.Location = [System.Drawing.Point]::new(22, 210)
$open.Size = [System.Drawing.Size]::new(125, 32)
$open.Add_Click($openApp)
$form.Controls.Add($open)
$refresh = [System.Windows.Forms.Button]::new()
$refresh.Text = '立即檢查'
$refresh.Location = [System.Drawing.Point]::new(160, 210)
$refresh.Size = [System.Drawing.Size]::new(125, 32)
$refresh.Add_Click({ $script:nextCheck = [datetime]::MinValue })
$form.Controls.Add($refresh)
$form.Add_FormClosing({
    if (-not $script:exiting) { $_.Cancel = $true; $form.Hide() }
})
function Show-PlayerStatus {
    $form.Show(); $form.WindowState = 'Normal'; $form.Activate()
    $script:nextCheck = [datetime]::MinValue
}
function Set-PlayerStatus($state, $summary, $details) {
    $notify.Icon = $icons[$state]
    $form.Icon = $icons[$state]
    $notify.Text = "$appName — $summary"
    $statusItem.Text = "服務狀態：$summary"
    $label.Text = "$summary`r`n`r`n$details`r`n`r`n最後檢查：$([datetime]::Now.ToString('HH:mm:ss'))"
}
$menu = [System.Windows.Forms.ContextMenuStrip]::new()
$statusItem = $menu.Items.Add('服務狀態：正在檢查…')
$statusItem.Add_Click({ Show-PlayerStatus })
[void]$menu.Items.Add('-')
$item = $menu.Items.Add($openLabel)
$item.Add_Click($openApp)
$item = $menu.Items.Add('查看服務狀態')
$item.Add_Click({ Show-PlayerStatus })
$item = $menu.Items.Add('查看活動記錄')
$item.Add_Click({ Start-Process notepad.exe -ArgumentList ('"' + (Join-Path $root 'logs\player.log') + '"') })
$item = $menu.Items.Add('查看錯誤記錄')
$item.Add_Click({ Start-Process notepad.exe -ArgumentList ('"' + (Join-Path $root 'logs\player-error.log') + '"') })
$item = $menu.Items.Add('啟動播放器（服務停止時）')
$item.Add_Click({
    try {
        Start-ScheduledTask -TaskName 'CueScore Player'
        $script:nextCheck = [datetime]::MinValue
    } catch {
        [void][System.Windows.Forms.MessageBox]::Show('無法啟動播放器，請確認 CueScore Player 工作排程。', $appName)
    }
})
[void]$menu.Items.Add('-')
$item = $menu.Items.Add('結束狀態圖示（播放器繼續執行）')
$item.Add_Click({ $script:exiting = $true; [System.Windows.Forms.Application]::Exit() })
$notify = [System.Windows.Forms.NotifyIcon]::new()
$notify.Icon = $icons.warning
$notify.Text = 'CueScore — 正在檢查服務'
$notify.ContextMenuStrip = $menu
$notify.Visible = $true
$notify.Add_DoubleClick({ Show-PlayerStatus })
# Poll asynchronously: a stalled service must never freeze the tray or window.
$timer = [System.Windows.Forms.Timer]::new()
$timer.Interval = 250
function Invoke-PlayerCheck {
    try {
        if ($null -ne $script:request) {
            if ($script:request.IsCompleted) {
                try {
                    $health = $script:request.GetAwaiter().GetResult() | ConvertFrom-Json
                    if ($health.ok -eq $true -and $health.authorized -eq $true -and $health.recognizerReady -eq $true) {
                        Set-PlayerStatus 'healthy' '正常運作' "播放器：可連線`r`n辨識工具：已就緒`r`n版本：$($health.appVersion)"
                    } else {
                        Set-PlayerStatus 'warning' '需要注意' "播放器：已回應`r`n健康：$($health.ok)　授權：$($health.authorized)`r`n辨識工具就緒：$($health.recognizerReady)"
                    }
                } catch {
                    Set-PlayerStatus 'offline' '無法連線' '播放器未回應或回應異常。可從右鍵選單啟動播放器。'
                } finally {
                    $script:client.Dispose(); $script:client = $null; $script:request = $null
                    $script:nextCheck = [datetime]::Now.AddSeconds(10)
                }
            } elseif (([datetime]::Now - $script:requestStarted).TotalSeconds -ge 3) {
                $script:client.CancelAsync(); $script:client.Dispose()
                $script:client = $null; $script:request = $null
                $script:nextCheck = [datetime]::Now.AddSeconds(10)
                Set-PlayerStatus 'offline' '連線逾時' '超過 3 秒未回應。狀態會自動重新檢查。'
            }
        } elseif ([datetime]::Now -ge $script:nextCheck) {
            $script:client = [System.Net.WebClient]::new()
            $script:client.Proxy = $null
            $script:client.Encoding = [System.Text.Encoding]::UTF8
            $script:requestStarted = [datetime]::Now
            $script:request = $script:client.DownloadStringTaskAsync([uri]"$url/api/health")
        }
    } catch {
        if ($script:client) { $script:client.Dispose() }
        $script:client = $null; $script:request = $null
        $script:nextCheck = [datetime]::Now.AddSeconds(10)
        Set-PlayerStatus 'offline' '檢查失敗' '暫時無法檢查服務，稍後會自動重試。'
    }
}
$timer.Add_Tick({ Invoke-PlayerCheck })
try {
    $timer.Start()
    if ($ShowStatus) { Show-PlayerStatus }
    [System.Windows.Forms.Application]::Run()
} finally {
    $timer.Stop(); $timer.Dispose()
    if ($script:client) { $script:client.CancelAsync(); $script:client.Dispose() }
    $notify.Visible = $false; $notify.Dispose(); $menu.Dispose(); $form.Dispose()
    foreach ($icon in $icons.Values) { $icon.Dispose() }
    $mutex.ReleaseMutex(); $mutex.Dispose()
}
