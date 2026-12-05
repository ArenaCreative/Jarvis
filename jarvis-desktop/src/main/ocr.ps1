# Text from an image or a PDF with the OCR built into Windows (Windows.Media.Ocr), all on this PC.
# PDFs: each page is rendered by Windows' own PDF renderer (Windows.Data.Pdf) and then OCR'd, so
# scanned and text PDFs both work. Run by src/main/vision.js with a file Jarvis wrote itself.
# Output (stdout, UTF-8): {"pages":[{"page":1,"lines":["..."]}],"pageCount":N,"language":"en-US"}
param(
  [Parameter(Mandatory = $true)][string]$Path,
  [int]$MaxPages = 20
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]

# WinRT async calls from PowerShell 5.1: wrap them in .NET Tasks and wait.
$extensions = [System.WindowsRuntimeSystemExtensions].GetMethods()
$asTaskOf = $extensions | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$asTaskAction = $extensions | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Wait-Op($operation, [Type]$type) {
  $task = $asTaskOf.MakeGenericMethod($type).Invoke($null, @($operation))
  $null = $task.Wait(-1)
  $task.Result
}
function Wait-Action($operation) { $null = $asTaskAction.Invoke($null, @($operation)).Wait(-1) }

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { throw 'Windows OCR has no language installed (Settings > Time & language > Language > add a language with OCR).' }

function Read-Lines($stream) {
  $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Wait-Op ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  @($result.Lines | ForEach-Object { $_.Text })
}

$file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync((Resolve-Path -LiteralPath $Path).Path)) ([Windows.Storage.StorageFile])
$pages = @()
$pageCount = 1
if ([IO.Path]::GetExtension($Path).ToLowerInvariant() -eq '.pdf') {
  $doc = Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $pageCount = [int]$doc.PageCount
  for ($i = 0; $i -lt [Math]::Min($pageCount, $MaxPages); $i++) {
    $page = $doc.GetPage([uint32]$i)
    $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    # About 200 dpi for letter-size pages: sharp enough for OCR, below the engine's size limit.
    $options.DestinationWidth = [uint32][Math]::Min(2400, [Math]::Max(1200, $page.Size.Width * 2.8))
    Wait-Action ($page.RenderToStreamAsync($stream, $options))
    $pages += @{ page = $i + 1; lines = @(Read-Lines $stream) }
    $page.Dispose()
  }
} else {
  $stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $pages += @{ page = 1; lines = @(Read-Lines $stream) }
}

@{ pages = $pages; pageCount = $pageCount; language = $engine.RecognizerLanguage.LanguageTag } | ConvertTo-Json -Depth 5 -Compress
