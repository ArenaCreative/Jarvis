# Sets the icon on your Jarvis shortcuts (Desktop and Start menu) to assets\icon\jarvis.ico, then refreshes the icon cache.
$ico = Join-Path $PSScriptRoot 'jarvis.ico'
$dirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'),
          "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
$sh = New-Object -ComObject WScript.Shell
foreach ($d in $dirs) {
  Get-ChildItem $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -match 'jarvis' } | ForEach-Object {
    $l = $sh.CreateShortcut($_.FullName); $l.IconLocation = "$ico,0"; $l.Save(); Write-Host "Updated $($_.FullName)"
  }
}
ie4uinit.exe -show
Write-Host "Done. If the icon still looks old, sign out and back in, or restart Explorer."
