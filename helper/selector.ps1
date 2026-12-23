param()

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# All native methods and the stdin reader are compiled once when the worker starts.
Add-Type -TypeDefinition @"
using System;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Threading;

public static class WbNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int index, int newLong);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}

public static class WbStdin {
  public static readonly ConcurrentQueue<string> Queue = new ConcurrentQueue<string>();
  public static void Start() {
    var thread = new Thread(delegate() {
      string line;
      while ((line = Console.In.ReadLine()) != null) Queue.Enqueue(line);
      Queue.Enqueue("__EOF__");
    });
    thread.IsBackground = true;
    thread.Start();
  }
}
"@

[WbNative]::SetProcessDPIAware() | Out-Null
[WbStdin]::Start()

$script:vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$script:screenBmp = New-Object System.Drawing.Bitmap($script:vs.Width, $script:vs.Height)
$script:darkBmp = New-Object System.Drawing.Bitmap($script:vs.Width, $script:vs.Height)
$script:alphaBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(110, 0, 0, 0))

$script:form = New-Object System.Windows.Forms.Form
$script:form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$script:form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$script:form.Bounds = New-Object System.Drawing.Rectangle($script:vs.X, $script:vs.Y, $script:vs.Width, $script:vs.Height)
$script:form.TopMost = $true
$script:form.ShowInTaskbar = $false
$script:form.Cursor = [System.Windows.Forms.Cursors]::Crosshair
$script:form.BackgroundImageLayout = [System.Windows.Forms.ImageLayout]::None
$script:form.GetType().GetProperty("DoubleBuffered", [System.Reflection.BindingFlags]"Instance,NonPublic").SetValue($script:form, $true, $null)
try {
  $styleFlags = [System.Windows.Forms.ControlStyles]::AllPaintingInWmPaint -bor [System.Windows.Forms.ControlStyles]::OptimizedDoubleBuffer
  $script:form.GetType().GetMethod("SetStyle", [System.Reflection.BindingFlags]"Instance,NonPublic").Invoke($script:form, @($styleFlags, $true)) | Out-Null
} catch {}

$script:selStart = [System.Drawing.Point]::Empty
$script:selEnd = [System.Drawing.Point]::Empty
$script:dragging = $false
$script:hasSel = $false
$script:action = "cancel"
$script:lastPaintRect = [System.Drawing.Rectangle]::Empty
$script:dirtyRect = [System.Drawing.Rectangle]::Empty
$script:busy = $false
$script:completing = $false
$script:requestId = ""
$script:previousForeground = [IntPtr]::Zero
$script:hideRestore = $false
$script:hideHwnd = [IntPtr]::Zero
$script:hideWasZoomed = $false
$script:selPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(79, 140, 255), 1)
$script:labelFont = New-Object System.Drawing.Font("Consolas", 10)
$script:labelBgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(200, 0, 0, 0))

function Set-OverlayTopMost {
  param([switch]$AllowActivate)
  if (-not $script:form -or -not $script:form.IsHandleCreated) { return }
  $ex = [WbNative]::GetWindowLong($script:form.Handle, -20)
  if (($ex -band 0x8) -eq 0) {
    [WbNative]::SetWindowLong($script:form.Handle, -20, ($ex -bor 0x8)) | Out-Null
  }
  # 已是 topmost 的窗口再传 HWND_TOPMOST 时，带 SWP_NOACTIVATE 不会把它挪到带顶
  # （实测被别的 topmost 窗口压住后 400 ms 都夺不回来）。截图选区是等待用户拖框的
  # 模态遮罩，所以这里允许激活：激活本身会把窗口抬到 topmost 带顶，Z 序立刻夺回。
  $flags = if ($AllowActivate) { 0x0003 } else { 0x0013 }
  [WbNative]::SetWindowPos($script:form.Handle, [IntPtr](-1), 0, 0, 0, 0, $flags) | Out-Null
}

# 遮罩必须既是 topmost 又是前台窗口：只要前台还留在 Harness 窗口上，用户在 Harness
# 区域里的第一次按下就会被系统当成“点击激活 Harness”，框选根本开始不了。
# 用 AttachThreadInput 绕过前台锁（脚本里还原 Codex 前台用的同一招）。
function Ensure-OverlayForeground {
  if (-not $script:form -or -not $script:form.IsHandleCreated) { return }
  $hwnd = $script:form.Handle
  $fg = [WbNative]::GetForegroundWindow()
  if ($fg -eq $hwnd) { return }
  # Windows 前台锁会间歇性拒绝 SetForegroundWindow：是否放行取决于「最后一次
  # 真实输入落在哪个进程」。被拒时遮罩抢不到前台，Codex/Harness 窗口保持
  # 高亮，用户在遮罩区域内的第一次按下会被系统当成「点击激活」，框选开始不了
  # ——这就是截图偶发失败（窗口处于高亮状态无法截图）的根源。合成一次 ALT
  # 按下/抬起（KEYEVENTF_KEYUP 只松键，不注入方向）会让系统认为本进程刚
  # 收过输入，前台锁随之放行；这是 LockSetForegroundWindow 时代以来广为人
  # 且无副作用的绕过手段。
  [WbNative]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [WbNative]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  $pidValue = 0
  $fgThread = [WbNative]::GetWindowThreadProcessId($fg, [ref]$pidValue)
  $myThread = [WbNative]::GetCurrentThreadId()
  $attached = $false
  if ($fgThread -ne 0 -and $fgThread -ne $myThread) {
    $attached = [WbNative]::AttachThreadInput($myThread, $fgThread, $true)
  }
  [void][WbNative]::ShowWindow($hwnd, 5)
  [void][WbNative]::BringWindowToTop($hwnd)
  [void][WbNative]::SetForegroundWindow($hwnd)
  [void][WbNative]::SetActiveWindow($hwnd)
  if ($attached) { [void][WbNative]::AttachThreadInput($myThread, $fgThread, $false) }
  # AttachThreadInput 本身也可能失败（前台线程正忙），一次失败不代表永远失败。
  # 这里做有界重试：最多 12 次、每次间隔 15 ms，确认拿到前台才收手。
  $attempts = 0
  while ((([WbNative]::GetForegroundWindow()) -ne $hwnd) -and ($attempts -lt 12)) {
    $attempts += 1
    Start-Sleep -Milliseconds 15
    $fg = [WbNative]::GetForegroundWindow()
    $pidValue = 0
    $fgThread = [WbNative]::GetWindowThreadProcessId($fg, [ref]$pidValue)
    $attached = $false
    if ($fgThread -ne 0 -and $fgThread -ne $myThread) {
      $attached = [WbNative]::AttachThreadInput($myThread, $fgThread, $true)
    }
    [void][WbNative]::BringWindowToTop($hwnd)
    [void][WbNative]::SetForegroundWindow($hwnd)
    if ($attached) { [void][WbNative]::AttachThreadInput($myThread, $fgThread, $false) }
  }
}

function Restore-PreviousForeground {
  $previous = $script:previousForeground
  $script:previousForeground = [IntPtr]::Zero
  if ($previous -eq [IntPtr]::Zero -or $previous -eq $script:form.Handle) { return }
  $pidValue = 0
  $previousThread = [WbNative]::GetWindowThreadProcessId($previous, [ref]$pidValue)
  if ($previousThread -eq 0) { return }
  $myThread = [WbNative]::GetCurrentThreadId()
  [WbNative]::AttachThreadInput($myThread, $previousThread, $true) | Out-Null
  [WbNative]::SetForegroundWindow($previous) | Out-Null
  [WbNative]::AttachThreadInput($myThread, $previousThread, $false) | Out-Null
}

function Hide-CodexWindow {
  # The foreground window at trigger time is the Codex window. Mirror
  # composer-screen-capture: minimize, wait until iconic, then let DWM settle
  # so CopyFromScreen does not catch the minimize animation.
  $hwnd = $script:previousForeground
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  if ([WbNative]::IsIconic($hwnd)) { return $true }
  $script:hideWasZoomed = [WbNative]::IsZoomed($hwnd)
  if (-not [WbNative]::ShowWindowAsync($hwnd, 6)) { return $false }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while (-not [WbNative]::IsIconic($hwnd) -and $sw.ElapsedMilliseconds -lt 1200) {
    Start-Sleep -Milliseconds 25
  }
  if (-not [WbNative]::IsIconic($hwnd)) { return $false }
  Start-Sleep -Milliseconds 300
  return $true
}

function Restore-HiddenWindow {
  $hwnd = $script:hideHwnd
  $script:hideHwnd = [IntPtr]::Zero
  if ($hwnd -eq [IntPtr]::Zero) { return }
  $pidValue = 0
  if ([WbNative]::GetWindowThreadProcessId($hwnd, [ref]$pidValue) -eq 0) { return }
  if ([WbNative]::IsIconic($hwnd)) {
    $cmd = 9
    if ($script:hideWasZoomed) { $cmd = 3 }
    [WbNative]::ShowWindowAsync($hwnd, $cmd) | Out-Null
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ([WbNative]::IsIconic($hwnd) -and $sw.ElapsedMilliseconds -lt 400) {
      Start-Sleep -Milliseconds 20
    }
  }
}

function Get-SelRect {
  $x = [Math]::Min($script:selStart.X, $script:selEnd.X)
  $y = [Math]::Min($script:selStart.Y, $script:selEnd.Y)
  $w = [Math]::Abs($script:selEnd.X - $script:selStart.X)
  $h = [Math]::Abs($script:selEnd.Y - $script:selStart.Y)
  return New-Object System.Drawing.Rectangle($x, $y, $w, $h)
}

function Add-DirtyRect {
  param([System.Drawing.Rectangle]$Rect)
  $padded = New-Object System.Drawing.Rectangle(($Rect.X - 60), ($Rect.Y - 60), ($Rect.Width + 120), ($Rect.Height + 120))
  if ($script:dirtyRect.Width -le 0 -or $script:dirtyRect.Height -le 0) {
    $script:dirtyRect = $padded
  } else {
    $script:dirtyRect = [System.Drawing.Rectangle]::Union($script:dirtyRect, $padded)
  }
  if ($script:paintTimer -and -not $script:paintTimer.Enabled) {
    $script:paintTimer.Start()
  }
}

function Save-Crop {
  $rect = Get-SelRect
  if ($rect.Width -lt 2 -or $rect.Height -lt 2) { return $null }
  $crop = New-Object System.Drawing.Bitmap($rect.Width, $rect.Height)
  $cg = [System.Drawing.Graphics]::FromImage($crop)
  $srcRect = New-Object System.Drawing.Rectangle(($script:vs.X + $rect.X), ($script:vs.Y + $rect.Y), $rect.Width, $rect.Height)
  $cg.DrawImage($script:screenBmp, (New-Object System.Drawing.Rectangle(0, 0, $rect.Width, $rect.Height)), $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
  $cg.Dispose()
  $tmp = Join-Path $env:TEMP ("wb-shot-crop-{0}.png" -f [Guid]::NewGuid().ToString("N"))
  $crop.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
  try {
    $clipImage = [System.Drawing.Image]::FromFile($tmp)
    [System.Windows.Forms.Clipboard]::SetImage($clipImage)
    $clipImage.Dispose()
  } catch {}
  $crop.Dispose()
  return $tmp
}

function Complete-Request {
  param([string]$Action, [string]$Path = "")
  $script:completing = $true
  $result = @{ action = $Action; path = $null }
  if ($Path) { $result.path = $Path }
  $json = $result | ConvertTo-Json -Compress
  [Console]::Out.WriteLine("RESULT`t$script:requestId`t$json")
  [Console]::Out.Flush()
  $script:hideWatchdog.Stop()
  $script:form.Hide()
  if ($script:hideRestore) {
    Restore-HiddenWindow
    $script:hideRestore = $false
  }
  Restore-PreviousForeground
  $script:busy = $false
  $script:completing = $false
  $script:requestId = ""
  $script:dragging = $false
  $script:hasSel = $false
  $script:lastPaintRect = [System.Drawing.Rectangle]::Empty
  $script:dirtyRect = [System.Drawing.Rectangle]::Empty
}

function Capture-Screen {
  $g = [System.Drawing.Graphics]::FromImage($script:screenBmp)
  $g.CopyFromScreen($script:vs.X, $script:vs.Y, 0, 0, $script:screenBmp.Size)
  $g.Dispose()
  $dg = [System.Drawing.Graphics]::FromImage($script:darkBmp)
  $dg.DrawImage($script:screenBmp, 0, 0)
  $dg.FillRectangle($script:alphaBrush, 0, 0, $script:vs.Width, $script:vs.Height)
  $dg.Dispose()
}

function Start-Capture {
  param([string]$ReqId, [bool]$Hide = $false)
  if ($script:busy) { return }
  $script:busy = $true
  $script:requestId = $ReqId
  $script:selStart = [System.Drawing.Point]::Empty
  $script:selEnd = [System.Drawing.Point]::Empty
  $script:dragging = $false
  $script:hasSel = $false
  $script:lastPaintRect = [System.Drawing.Rectangle]::Empty
  $script:dirtyRect = [System.Drawing.Rectangle]::Empty
  $script:hideRestore = $false
  $script:hideHwnd = [IntPtr]::Zero
  $script:hideWasZoomed = $false
  $script:previousForeground = [WbNative]::GetForegroundWindow()
  if ($Hide) {
    if (-not (Hide-CodexWindow)) {
      Complete-Request "cancel"
      return
    }
    $script:hideRestore = $true
    $script:hideHwnd = $script:previousForeground
    $script:hideWatchdog.Start()
  }
  Capture-Screen
  $script:form.BackgroundImage = $script:darkBmp
  $script:form.Invalidate()
  $script:form.Show()
  Set-OverlayTopMost -AllowActivate
  Ensure-OverlayForeground
  $script:form.Activate()
}

$script:form.Add_Paint({
  if (-not $script:hasSel) {
    $script:lastPaintRect = [System.Drawing.Rectangle]::Empty
    return
  }
  $rect = Get-SelRect
  if ($rect.Width -lt 1 -or $rect.Height -lt 1) {
    $script:lastPaintRect = [System.Drawing.Rectangle]::Empty
    return
  }
  $g = $_.Graphics
  $srcRect = New-Object System.Drawing.Rectangle(($script:vs.X + $rect.X), ($script:vs.Y + $rect.Y), $rect.Width, $rect.Height)
  $g.DrawImage($script:screenBmp, $rect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
  $g.DrawRectangle($script:selPen, $rect)
  $label = ("{0} x {1}" -f $rect.Width, $rect.Height)
  $lx = $rect.X + [int]($rect.Width / 2) - 50
  $ly = $rect.Y - 26
  if ($ly -lt 0) { $ly = $rect.Y + $rect.Height + 6 }
  $g.FillRectangle($script:labelBgBrush, $lx, $ly, 100, 20)
  $g.DrawString($label, $script:labelFont, [System.Drawing.Brushes]::White, ($lx + 5), ($ly + 3))
  $script:lastPaintRect = $rect
})

$script:form.Add_MouseDown({
  if ($_.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
  if ($script:lastPaintRect.Width -gt 0 -and $script:lastPaintRect.Height -gt 0) {
    Add-DirtyRect $script:lastPaintRect
  }
  $script:selStart = $_.Location
  $script:selEnd = $_.Location
  $script:dragging = $true
  $script:hasSel = $false
})

$script:form.Add_MouseMove({
  if (-not $script:dragging) { return }
  if ($_.Location.X -eq $script:selEnd.X -and $_.Location.Y -eq $script:selEnd.Y) { return }
  $script:selEnd = $_.Location
  $script:hasSel = $true
  if ($script:lastPaintRect.Width -gt 0 -and $script:lastPaintRect.Height -gt 0) {
    Add-DirtyRect $script:lastPaintRect
  }
  Add-DirtyRect (Get-SelRect)
})

$script:form.Add_MouseUp({
  if (-not $script:dragging) { return }
  $script:dragging = $false
  $script:selEnd = $_.Location
  $script:hasSel = $true
  $rect = Get-SelRect
  if ($rect.Width -ge 2 -and $rect.Height -ge 2) {
    $tmp = Save-Crop
    if ($tmp) {
      Complete-Request "confirm" $tmp
    } else {
      Complete-Request "cancel"
    }
  } else {
    Complete-Request "cancel"
  }
})

$script:form.KeyPreview = $true
$script:form.Add_KeyDown({
  if ($_.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
    $_.SuppressKeyPress = $true
    Complete-Request "cancel"
  } elseif ($_.KeyCode -eq [System.Windows.Forms.Keys]::Enter -and $script:hasSel) {
    $rect = Get-SelRect
    $tmp = Save-Crop
    if ($tmp) { Complete-Request "confirm" $tmp } else { Complete-Request "cancel" }
  }
})

$script:form.Add_FormClosing({
  if ($script:busy) {
    $_.Cancel = $true
    Complete-Request "cancel"
  }
})

# 事件驱动的 Z 序/前台断言：Harness 窗口一激活（实测能在 50 ms 内压到遮罩之上，
# 点击就落到它上面），立刻把遮罩重新压回最前并夺回前台。
$script:form.Add_Deactivate({
  if (-not $script:busy -or $script:completing -or -not $script:form.Visible) { return }
  Set-OverlayTopMost -AllowActivate
  Ensure-OverlayForeground
})

$script:topTimer = New-Object System.Windows.Forms.Timer
$script:topTimer.Interval = 40
$script:topTimer.Add_Tick({
  if (-not $script:busy -or $script:completing -or -not $script:form.Visible) { return }
  # 选区未确认之前持续断言：Harness 窗口（或任何 topmost 窗口）一压上来，
  # 用户在它区域内的按下就不再产生框选。断言同时夺回前台，保证 Esc/Enter 有效。
  Set-OverlayTopMost -AllowActivate
  if (([WbNative]::GetForegroundWindow()) -ne $script:form.Handle) { Ensure-OverlayForeground }
})
$script:topTimer.Start()

## Safety net for hide-mode only: if the picker is abandoned, restore Codex.
$script:hideWatchdog = New-Object System.Windows.Forms.Timer
$script:hideWatchdog.Interval = 120000
$script:hideWatchdog.Add_Tick({
  if ($script:busy -and $script:hideRestore) { Complete-Request "cancel" }
})

$script:paintTimer = New-Object System.Windows.Forms.Timer
$script:paintTimer.Interval = 16
$script:paintTimer.Add_Tick({
  $script:paintTimer.Stop()
  $rect = $script:dirtyRect
  $script:dirtyRect = [System.Drawing.Rectangle]::Empty
  if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
    $script:form.Invalidate($rect)
    $script:form.Update()
  }
})

$script:pollTimer = New-Object System.Windows.Forms.Timer
$script:pollTimer.Interval = 10
$script:pollTimer.Add_Tick({
  $line = $null
  while ([WbStdin]::Queue.TryDequeue([ref]$line)) {
    if ($line -eq "__EOF__") {
      $script:pollTimer.Stop()
      $script:context.ExitThread()
      return
    }
    if ($line -eq "quit") {
      $script:pollTimer.Stop()
      $script:context.ExitThread()
      return
    }
    if ($line.StartsWith("capture ")) {
      $parts = $line.Split(' ')
      Start-Capture $parts[1] (($parts.Length -gt 2) -and ($parts[2] -eq 'hide'))
    }
  }
})

$script:context = New-Object System.Windows.Forms.ApplicationContext
$script:pollTimer.Start()
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
[System.Windows.Forms.Application]::Run($script:context) | Out-Null

$script:topTimer.Stop(); $script:topTimer.Dispose()
$script:paintTimer.Stop(); $script:paintTimer.Dispose()
$script:pollTimer.Stop(); $script:pollTimer.Dispose()
$script:form.Dispose()
$script:selPen.Dispose()
$script:labelFont.Dispose()
$script:labelBgBrush.Dispose()
$script:alphaBrush.Dispose()
$script:screenBmp.Dispose()
$script:darkBmp.Dispose()
