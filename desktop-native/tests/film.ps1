# All that changes on the screen, until somebody ends this: powershell -File tests/film.ps1 <folder>
# Each picture has the time as its name, in milliseconds as JavaScript counts them, and half the size of the screen.
param([string]$Folder)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
# As in screen.ps1.
Add-Type -Namespace Screen -Name User -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[Screen.User]::SetProcessDPIAware() | Out-Null
New-Item -ItemType Directory -Force $Folder | Out-Null
$all = [System.Windows.Forms.SystemInformation]::VirtualScreen
$picture = New-Object System.Drawing.Bitmap $all.Width, $all.Height
$brush = [System.Drawing.Graphics]::FromImage($picture)
$last = ''
while ($true) {
  $time = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $brush.CopyFromScreen($all.Left, $all.Top, 0, 0, $picture.Size)
  $small = New-Object System.Drawing.Bitmap $picture, ([int]($all.Width / 2)), ([int]($all.Height / 2))
  $file = New-Object IO.MemoryStream
  $small.Save($file, [System.Drawing.Imaging.ImageFormat]::Jpeg)
  $is = [Convert]::ToBase64String($file.ToArray())
  if ($is -ne $last) { [IO.File]::WriteAllBytes("$Folder\$time.jpg", $file.ToArray()) }
  $last = $is
  $small.Dispose()
  Start-Sleep -Milliseconds 80
}
