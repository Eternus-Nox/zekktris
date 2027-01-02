# Pictures of a part of the screen, one after the other: only those that differ from the one before.
param([string]$To, [int]$Count = 60, [int]$Left = 290, [int]$Top = 90, [int]$Width = 920, [int]$Height = 720)
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
$clock = [Diagnostics.Stopwatch]::StartNew()
$began = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
$all = New-Object Collections.ArrayList
"ready $began"
foreach ($n in 1..$Count) {
  $one = New-Object Drawing.Bitmap $Width, $Height
  $at = $clock.ElapsedMilliseconds
  $pen = [Drawing.Graphics]::FromImage($one)
  $pen.CopyFromScreen($Left, $Top, 0, 0, $one.Size)
  $pen.Dispose()
  [void]$all.Add(@($at, $one))
  Start-Sleep -Milliseconds 15
}
$before = ''
foreach ($pair in $all) {
  $one = $pair[1]
  $dots = foreach ($x in 30, 60, 300, 450, 700, 815, 860, 885) { foreach ($y in 12, 26, 40, 200, 380, 600) { $one.GetPixel($x, $y).ToArgb() } }
  $is = $dots -join ' '
  if ($is -ne $before) { $one.Save(('{0}-{1:d5}.png' -f $To, [int]$pair[0]), [Drawing.Imaging.ImageFormat]::Png); "picture at $($began + $pair[0])" }
  $before = $is
}
