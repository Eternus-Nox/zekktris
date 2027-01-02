# What is on the screen right now: powershell -File tests/screen.ps1 <file.png>
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
# Otherwise Windows tells of a smaller screen where everything is larger.
Add-Type -Namespace Screen -Name User -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[Screen.User]::SetProcessDPIAware() | Out-Null
$all = [System.Windows.Forms.SystemInformation]::VirtualScreen
$picture = New-Object System.Drawing.Bitmap $all.Width, $all.Height
[System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($all.Left, $all.Top, 0, 0, $picture.Size)
$picture.Save($args[0], [System.Drawing.Imaging.ImageFormat]::Png)
