# Sets Ollama's memory-saving options as Windows USER environment variables (no admin needed).
# Run once from PowerShell:  powershell -ExecutionPolicy Bypass -File .\ollama-lighter.ps1
# Then quit Ollama from its tray icon and start it again. To undo, run it with -Undo.
param([switch]$Undo)
$vars = [ordered]@{
  OLLAMA_KEEP_ALIVE        = '3m'    # unload a model 3 minutes after its last use (default 5m; -1 = never)
  OLLAMA_FLASH_ATTENTION   = '1'     # lower memory for long contexts
  OLLAMA_KV_CACHE_TYPE     = 'q8_0'  # half-size context cache, very small quality cost
  OLLAMA_MAX_LOADED_MODELS = '2'     # chat model + embeddings; never chat + vision + embeddings
}
foreach ($k in $vars.Keys) {
  if ($Undo) { [Environment]::SetEnvironmentVariable($k, $null, 'User'); "removed $k" }
  else { [Environment]::SetEnvironmentVariable($k, $vars[$k], 'User'); "$k = $($vars[$k])" }
}
"Now quit Ollama from the tray and start it again."
