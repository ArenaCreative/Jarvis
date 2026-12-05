# Fixed script run by games.js: every 5 s, prints ONE JSON array of "name|path" for every process
# that has a path, and only when that list changed. No filtering here; games.js decides what a game is.
# A process's path is looked up once (by id + name); later rounds only look up processes not seen before.
$ErrorActionPreference = 'SilentlyContinue'
$last = ''
$paths = @{}
while ($true) {
  $procs = @(Get-Process)
  $seen = @{}
  foreach ($p in $procs) {
    $key = "$($p.Id)|$($p.ProcessName)"
    $seen[$key] = $true
    if (-not $paths.ContainsKey($key)) { $paths[$key] = [string]$p.Path }
  }
  foreach ($k in @($paths.Keys)) { if (-not $seen.ContainsKey($k)) { $paths.Remove($k) } }
  $list = @($paths.GetEnumerator() | Where-Object { $_.Value } | ForEach-Object { "$($_.Key.Split('|')[1]).exe|$($_.Value)" } | Sort-Object -Unique)
  $json = ConvertTo-Json -InputObject $list -Compress
  if ($json -ne $last) {
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
    $last = $json
  }
  Start-Sleep -Seconds 5
}
