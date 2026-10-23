param([Parameter(Mandatory = $true)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
# Use .NET APIs rather than optional PowerShell utility/archive modules.
function Get-Sha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose(); $stream.Dispose() }
}
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version
$exe = Join-Path $root 'src-tauri\target\release\select2ai-tauri.exe'
if (-not (Test-Path $exe)) { throw 'Build the release executable first.' }
$productVersion = (Get-Item $exe).VersionInfo.ProductVersion
if ($productVersion -ne $version) { throw "Rebuild release: executable version '$productVersion' does not match '$version'." }
# Package only the byte-for-byte pinned OCR payload, never an arbitrary runtime tree.
$runtime = Join-Path $root '.amp\in\ocr-runtime'
$pinnedManifest = Join-Path $PSScriptRoot 'prepare-ocr-runtime.manifest.json'
$runtimeManifest = Join-Path $runtime 'manifest.json'
if (-not (Test-Path $pinnedManifest -PathType Leaf) -or -not (Test-Path $runtimeManifest -PathType Leaf)) {
    throw 'Prepare the pinned OCR runtime first: node scripts/prepare-ocr-runtime.cjs'
}
$manifestHash = Get-Sha256 $pinnedManifest
if ($manifestHash -ne (Get-Sha256 $runtimeManifest)) { throw 'OCR manifest differs from the source-pinned manifest.' }
$manifest = Get-Content $pinnedManifest -Raw | ConvertFrom-Json
if ($manifest.schemaVersion -ne 1 -or $manifest.engine -ne 'tesseract-5.2.0' -or $manifest.architecture -ne 'x86_64') { throw 'Unsupported OCR runtime manifest.' }
$runtimeFiles = @('manifest.json')
$runtimeHashes = @{ 'manifest.json' = $manifestHash }
foreach ($entry in $manifest.files) {
    $relative = [string]$entry.path
    if ($relative -notmatch '^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*$' -or $relative -match '(^|/)\.\.?(/|$)' -or $entry.sha256 -notmatch '^[a-f0-9]{64}$') { throw "Invalid pinned OCR entry: $relative" }
    if ($runtimeFiles -contains $relative) { throw "Duplicate pinned OCR entry: $relative" }
    $sourceFile = Join-Path $runtime $relative
    if (-not (Test-Path $sourceFile -PathType Leaf) -or (Get-Sha256 $sourceFile) -ne $entry.sha256) { throw "Missing or changed pinned OCR file: $relative" }
    $runtimeFiles += $relative
    $runtimeHashes[$relative] = [string]$entry.sha256
}
foreach ($required in @('tesseract50.dll','leptonica-1.82.0.dll','msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll','tessdata/eng.traineddata','tessdata/chi_sim.traineddata','THIRD-PARTY-NOTICES.txt')) {
    if ($runtimeFiles -cnotcontains $required) { throw "OCR manifest omits required file: $required" }
}
if (-not @($runtimeFiles | Where-Object { $_ -like 'licenses/*' }).Count) { throw 'OCR manifest omits third-party licenses.' }
$revision = git --no-pager -C $root rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw 'Cannot determine source revision.' }
$changes = git --no-optional-locks -C $root status --porcelain
if ($LASTEXITCODE -ne 0) { throw 'Cannot determine source tree status.' }
$treeState = if ($changes) { 'Modified working tree (includes uncommitted changes; revision is the base)' } else { 'Clean committed revision' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
$name = "Select2AI-$version-windows-x64-portable"
$folder = Join-Path $output $name
$zip = "$folder.zip"
$checksums = Join-Path $output "$name.sha256"
if ((Test-Path $folder) -or (Test-Path $zip) -or (Test-Path $checksums)) {
    throw 'Output already exists. Choose a fresh output directory; existing packages are never overwritten.'
}
New-Item -ItemType Directory -Path $folder -Force | Out-Null
Copy-Item $exe (Join-Path $folder 'Select2AI.exe')
'[portable]' | Set-Content (Join-Path $folder 'portable.ini') -Encoding ASCII
Copy-Item (Join-Path $root 'docs\portable.md') (Join-Path $folder 'README.md')
# Keep relative usage-guide links usable in the extracted portable package.
Copy-Item (Join-Path $root 'docs\*') $folder -Recurse
Copy-Item (Join-Path $root 'extension') $folder -Recurse
foreach ($relative in $runtimeFiles) {
    $targetFile = Join-Path (Join-Path $folder 'ocr-runtime') $relative
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($targetFile)) | Out-Null
    Copy-Item (Join-Path $runtime $relative) $targetFile
    if ((Get-Sha256 $targetFile) -ne $runtimeHashes[$relative]) { throw "Packaged OCR file changed during copy: $relative" }
}
$exeHash = Get-Sha256 $exe
@("Version: $version", "Source revision: $revision", "Source state: $treeState", "Build configuration: release (unsigned)", "Executable SHA256: $exeHash", "OCR manifest SHA256: $manifestHash", "OCR engine: $($manifest.engine)") |
    Set-Content (Join-Path $folder 'BUILD.txt') -Encoding UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($folder, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$zipHash = Get-Sha256 $zip
"$zipHash  $name.zip" | Set-Content $checksums -Encoding ASCII
Write-Output "Portable ZIP: $zip"
Write-Output "Checksum: $checksums"
