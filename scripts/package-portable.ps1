param(
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [string]$ExePath,
    [ValidateSet('core', 'pro')][string]$Edition = 'core',
    [string]$CoreSourceDirectory,
    [string]$ProSourceDirectory,
    [string]$CoreRevision,
    [string]$ProRevision,
    [string]$VersionConfigPath,
    [string]$FrontendMetadataPath,
    [string]$ThirdPartyNoticesPath,
    [string]$ProLicensePath,
    [string]$OcrRuntimeDirectory,
    [string]$OcrManifestPath,
    [string]$ReceiptPath
)
$ErrorActionPreference = 'Stop'
if (-not $CoreSourceDirectory) { $CoreSourceDirectory = Split-Path $PSScriptRoot -Parent }
# Public CI builds core only. Pro assembly and private-source validation stay local.
# Revision arguments are assertions against the source trees, never provenance overrides.
function Get-Sha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose(); $stream.Dispose() }
}
function Require-File([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Required file is missing: $Path" }
    if ((Get-Item -LiteralPath $Path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked package inputs are not allowed: $Path" }
}
function Invoke-SourceGit([string]$Directory, [string]$Arguments) {
    # Capture NUL-delimited UTF-8 paths without PowerShell's native line splitting.
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = 'git'
    $info.Arguments = $Arguments
    $info.WorkingDirectory = $Directory
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = New-Object Text.UTF8Encoding($false)
    $process = [Diagnostics.Process]::Start($info)
    try {
        $errors = $process.StandardError.ReadToEndAsync()
        $text = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        $errors.GetAwaiter().GetResult() | Out-Null
        @{ exitCode = $process.ExitCode; text = $text }
    } finally { $process.Dispose() }
}
function Get-SourceState([string]$Directory, [string]$ExpectedRevision) {
    $text = & node (Join-Path $CoreSourceDirectory 'scripts\source-provenance.cjs') snapshot --core-root $Directory
    if ($LASTEXITCODE -ne 0) { throw "Cannot validate source snapshot: $Directory" }
    $state = ($text -join "`n") | ConvertFrom-Json
    if ($ExpectedRevision -and $ExpectedRevision -cne $state.revision) { throw "Source revision does not match requested revision: $Directory" }
    [ordered]@{
        revision = $state.revision; dirty = ($state.workingTree -eq 'modified')
        sourceSha256 = $state.sourceSha256; sourceHashAlgorithm = $state.sourceHashAlgorithm
        sourcePolicy = $state.sourcePolicy; excludedGeneratedPaths = $state.excludedGeneratedPaths
        sourceScope = 'working-tree files, not a committed revision; tracked and untracked nonignored paths; git-nonignored-v2 excludes generated build-provenance.json'
    }
}
function Verify-ExecutableSource([string]$Executable) {
    $arguments = @((Join-Path $root 'scripts\source-provenance.cjs'), 'verify', '--core-root', $root, '--assembly-root', $assemblyRoot, '--edition', $Edition, '--profile', 'release', '--exe', $Executable, '--frontend-manifest', $FrontendMetadataPath)
    if ($ReceiptPath) {
        & node @arguments --receipt $ReceiptPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Build receipt verification failed against actual executable/current source.' }
    }
    $text = & node @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Executable source provenance validation failed; rebuild from reviewed inputs.' }
    ($text -join "`n") | ConvertFrom-Json
}
function Assert-RelativePath([string]$Relative) {
    if ($Relative -notmatch '^[A-Za-z0-9_+.-]+(?:/[A-Za-z0-9_+.-]+)*$' -or $Relative -match '(^|/)\.\.?(/|$)') { throw "Unsafe package input path: $Relative" }
}
function Copy-Verified([string]$Source, [string]$Target, [string]$ExpectedHash) {
    Require-File $Source
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Target)) | Out-Null
    Copy-Item -LiteralPath $Source -Destination $Target
    if ((Get-Sha256 $Target) -cne $ExpectedHash) { throw "Package input changed during copy: $Source" }
}
$Edition = $Edition.ToLowerInvariant()
$root = [IO.Path]::GetFullPath($CoreSourceDirectory)
$assemblyRoot = $root
if ($Edition -eq 'pro') {
    if (-not $ProSourceDirectory) { throw 'Pro packaging requires the local private ProSourceDirectory.' }
    $assemblyRoot = [IO.Path]::GetFullPath($ProSourceDirectory)
} elseif ($ProSourceDirectory -or $ProRevision -or $ProLicensePath -or $OcrRuntimeDirectory -or $OcrManifestPath) {
    throw 'Core packaging does not accept Pro or OCR inputs.'
}
$coreState = Get-SourceState $root $CoreRevision
$proState = if ($Edition -eq 'pro') { Get-SourceState $assemblyRoot $ProRevision } else { $null }
if (-not $VersionConfigPath) { $VersionConfigPath = Join-Path $assemblyRoot 'src-tauri\tauri.conf.json' }
if (-not $ExePath) { $ExePath = Join-Path $assemblyRoot $(if ($Edition -eq 'pro') { 'src-tauri\target\release\hupomnema-pro.exe' } else { 'src-tauri\target\release\select2ai-tauri.exe' }) }
if (-not $FrontendMetadataPath) { $FrontendMetadataPath = Join-Path $assemblyRoot 'dist\build-variant.json' }
if (-not $ThirdPartyNoticesPath) { $ThirdPartyNoticesPath = Join-Path $root 'THIRD-PARTY-NOTICES.txt' }
foreach ($file in @($VersionConfigPath, $ExePath, $FrontendMetadataPath, $ThirdPartyNoticesPath, (Join-Path $root 'LICENSE'))) { Require-File $file }
$version = [string](Get-Content -LiteralPath $VersionConfigPath -Raw | ConvertFrom-Json).version
$productName = if ($Edition -eq 'core') { 's2ai' } else { 'Hupomnema' }
$executableName = "$productName.exe"
if ([string](Get-Content -LiteralPath $VersionConfigPath -Raw | ConvertFrom-Json).productName -cne $productName) { throw 'Product brand does not match edition.' }
if ($version -notmatch '^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$') { throw 'Invalid version configuration.' }
$productVersion = (Get-Item -LiteralPath $ExePath).VersionInfo.ProductVersion
if ($productVersion -cne $version) { throw "Rebuild release: executable version '$productVersion' does not match '$version'." }
$metadataHash = Get-Sha256 $FrontendMetadataPath
$frontend = Get-Content -LiteralPath $FrontendMetadataPath -Raw | ConvertFrom-Json
if ($frontend.schemaVersion -ne 1 -or $frontend.edition -cne $Edition) { throw 'Frontend build edition does not match the requested package.' }
$expectedFeatures = if ($Edition -eq 'pro') { @('pro') } else { @() }
if (@($frontend.features).Count -ne $expectedFeatures.Count -or (@($frontend.features) -join ',') -cne ($expectedFeatures -join ',')) { throw 'Unexpected frontend features for package edition.' }
if (-not @($frontend.assets).Count) { throw 'Frontend asset hashes are missing.' }
$assetRoot = Split-Path ([IO.Path]::GetFullPath($FrontendMetadataPath)) -Parent
$assetPaths = @()
foreach ($asset in $frontend.assets) {
    $relative = [string]$asset.path
    Assert-RelativePath $relative
    if ($relative -ieq 'build-variant.json' -or $assetPaths -contains $relative -or $asset.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw "Invalid frontend asset entry: $relative" }
    $assetFile = Join-Path $assetRoot $relative
    Require-File $assetFile
    if ((Get-Sha256 $assetFile) -cne $asset.sha256) { throw "Frontend asset changed after build: $relative" }
    $assetPaths += $relative
}
$actualAssets = @(Get-ChildItem -LiteralPath $assetRoot -File -Recurse | Where-Object { $_.FullName -ne [IO.Path]::GetFullPath($FrontendMetadataPath) } | ForEach-Object { $_.FullName.Substring($assetRoot.Length + 1).Replace('\', '/') })
if (@(Compare-Object @($assetPaths | Sort-Object) @($actualAssets | Sort-Object)).Count) { throw 'Frontend asset set differs from the build manifest.' }
# These markers must be referenced by the executable, not supplied as user labels.
$binary = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($ExePath))
$editionMarkers = @([regex]::Matches($binary, 'SELECT2AI_EDITION_(CORE|PRO)') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if ($editionMarkers.Count -ne 1 -or $editionMarkers[0] -cne $Edition.ToUpperInvariant()) { throw 'Executable edition marker does not match the requested package.' }
$frontendMarkers = @([regex]::Matches($binary, 'SELECT2AI_FRONTEND_SHA256_([a-f0-9]{64})') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if ($frontendMarkers.Count -ne 1 -or $frontendMarkers[0] -cne $metadataHash) { throw 'Executable does not embed this frontend build manifest hash. Rebuild the executable.' }
$featureMarkers = @([regex]::Matches($binary, 'SELECT2AI_FEATURES_([a-z0-9,-]*)_END') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if ($featureMarkers.Count -ne 1) { throw 'Executable Cargo feature metadata is missing or ambiguous.' }
$cargoFeatures = @($featureMarkers[0].Split(',') | Where-Object { $_ })
if ($cargoFeatures -contains 'development') { throw 'Development builds cannot be packaged as release artifacts.' }
if (@($cargoFeatures | Where-Object { $_ -notin @('local-agents', 'hermes', 'obsidian', 'ocr', 'development') }).Count) { throw 'Executable has unknown Cargo features.' }
if (($Edition -eq 'core' -and $cargoFeatures.Count) -or ($Edition -eq 'pro' -and ($cargoFeatures -join ',') -cne 'local-agents,hermes,obsidian,ocr')) { throw 'Executable Cargo features do not match package edition.' }
$binary = $null
$exeHash = Get-Sha256 $ExePath
$provenance = Verify-ExecutableSource $ExePath
if ($provenance.exeSha256 -cne $exeHash) { throw 'Executable changed during provenance validation.' }
if ($provenance.identity.productVersion -cne $version) { throw 'Executable provenance product version does not match package authority.' }
if ($provenance.identity.productName -cne $productName -or $frontend.productName -cne $productName) { throw 'Executable/frontend product brand does not match package.' }
$guidePath = Join-Path $root 'README_core.md'
Require-File $guidePath
$guideHash = Get-Sha256 $guidePath
# Core never reads OCR inputs; Pro keeps the complete source-pinned OCR checks.
$runtimeFiles = @()
$runtimeHashes = @{}
$manifestHash = $null
$manifest = $null
if ($Edition -eq 'pro') {
    if (-not $ProLicensePath) { $ProLicensePath = Join-Path $assemblyRoot 'LICENSE' }
    Require-File $ProLicensePath
    if ((Get-Item -LiteralPath $ProLicensePath).Length -eq 0) { throw 'The private Pro license is empty.' }
    if (-not $OcrRuntimeDirectory) { $OcrRuntimeDirectory = Join-Path $assemblyRoot '.amp\in\ocr-runtime' }
    if (-not $OcrManifestPath) { $OcrManifestPath = Join-Path $assemblyRoot 'scripts\prepare-ocr-runtime.manifest.json' }
    Require-File $OcrManifestPath
    $sourcePinnedManifest = Join-Path $assemblyRoot 'scripts\prepare-ocr-runtime.manifest.json'
    Require-File $sourcePinnedManifest
    if ((Get-Sha256 $OcrManifestPath) -cne (Get-Sha256 $sourcePinnedManifest)) { throw 'OCR manifest differs from the source-pinned manifest.' }
    $runtimeManifest = Join-Path $OcrRuntimeDirectory 'manifest.json'
    Require-File $runtimeManifest
    $manifestHash = Get-Sha256 $OcrManifestPath
    if ($manifestHash -cne (Get-Sha256 $runtimeManifest)) { throw 'OCR manifest differs from the source-pinned manifest.' }
    $manifest = Get-Content -LiteralPath $OcrManifestPath -Raw | ConvertFrom-Json
    if ($manifest.schemaVersion -ne 1 -or $manifest.engine -cne 'tesseract-5.2.0' -or $manifest.architecture -cne 'x86_64') { throw 'Unsupported OCR runtime manifest.' }
    $runtimeFiles = @('manifest.json')
    $runtimeHashes['manifest.json'] = $manifestHash
    foreach ($entry in $manifest.files) {
        $relative = [string]$entry.path
        Assert-RelativePath $relative
        if ($entry.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $runtimeFiles -contains $relative) { throw "Invalid or duplicate pinned OCR entry: $relative" }
        $sourceFile = Join-Path $OcrRuntimeDirectory $relative
        Require-File $sourceFile
        if ((Get-Sha256 $sourceFile) -cne $entry.sha256) { throw "Missing or changed pinned OCR file: $relative" }
        $runtimeFiles += $relative
        $runtimeHashes[$relative] = [string]$entry.sha256
    }
    foreach ($required in @('tesseract50.dll', 'leptonica-1.82.0.dll', 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'tessdata/eng.traineddata', 'tessdata/chi_sim.traineddata', 'THIRD-PARTY-NOTICES.txt')) {
        if ($runtimeFiles -cnotcontains $required) { throw "OCR manifest omits required file: $required" }
    }
    if (-not @($runtimeFiles | Where-Object { $_ -like 'licenses/*' }).Count) { throw 'OCR manifest omits third-party licenses.' }
}
$legalFiles = @([ordered]@{ source = (Join-Path $root 'LICENSE'); path = 'LICENSE' }, [ordered]@{ source = $ThirdPartyNoticesPath; path = 'THIRD-PARTY-NOTICES.txt' })
$licenseDirectory = Join-Path $root 'third-party-licenses'
if (-not (Test-Path -LiteralPath $licenseDirectory -PathType Container)) { throw 'Collect third-party license texts before packaging.' }
foreach ($file in Get-ChildItem -LiteralPath $licenseDirectory -Recurse -File) {
    $relative = $file.FullName.Substring($licenseDirectory.Length + 1).Replace('\', '/')
    Assert-RelativePath $relative
    $legalFiles += [ordered]@{ source = $file.FullName; path = "third-party-licenses/$relative" }
}
if ($legalFiles.Count -le 2) { throw 'Third-party license texts are missing.' }
if ($Edition -eq 'pro') { $legalFiles += [ordered]@{ source = $ProLicensePath; path = 'PRO-LICENSE.txt' } }
foreach ($entry in $legalFiles) { Require-File $entry.source; $entry.sha256 = Get-Sha256 $entry.source }
$output = [IO.Path]::GetFullPath($OutputDirectory)
$name = "$productName-$version-windows-x64-portable"
$folder = Join-Path $output $name
$zip = "$folder.zip"
$checksums = Join-Path $output "$name.sha256"
if ((Test-Path -LiteralPath $folder) -or (Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath $checksums)) { throw 'Output already exists. Choose a fresh output directory; existing packages are never overwritten.' }
foreach ($sourceRoot in @($root, $assemblyRoot) | Select-Object -Unique) {
    $prefix = [IO.Path]::GetFullPath($sourceRoot).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if ($output.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        $relative = $output.Substring($prefix.Length).Replace('\', '/') + '/BUILD.json'
        $ignored = Invoke-SourceGit $sourceRoot ('check-ignore --quiet --no-index -- "' + $relative + '"')
        if ($ignored.exitCode -ne 0) { throw 'Package output inside a source repository must be Git-ignored (use .amp/in or src-tauri/target).' }
    }
}
try {
[IO.Directory]::CreateDirectory($folder) | Out-Null
Copy-Verified $ExePath (Join-Path $folder $executableName) $exeHash
'[portable]' | Set-Content (Join-Path $folder 'portable.ini') -Encoding ASCII
$readme = @"
# $productName portable

Version: $version

Extract this entire folder to a writable location and run $executableName.
Keep portable.ini next to the executable. Settings and local history are created
in this portable folder when the app runs; no personal data is shipped.

Configure an API provider and model in Settings. Select text in another app and
use the selection shortcut to open an action. Open Chat for normal conversations;
profiles and context settings are available in the app.

Read README_core.md for the shared UI, background gestures, keyboard shortcuts,
configuration, backup and upgrade instructions (Chinese).

The extension folder contains the optional browser extension. In a Chromium-based
browser, enable developer mode on the extensions page and load that folder unpacked.

Close $productName before moving or replacing the portable folder. Back up your own
settings and history separately before upgrading. BUILD.json records the package
edition, executable hash, frontend assets and source working-tree state. Source
hashes describe actual working-tree files, not a committed revision; a null source
revision means the repository has no HEAD commit. Dirty trees include local changes.

s2ai source is licensed under the included LICENSE. Third-party notices and license
texts are included separately. Public CI validates s2ai; Hupomnema assembly and
validation run locally and are not evidence that source migration is complete.
"@
if ($Edition -eq 'pro') { $readme += "`nThis package also contains the pinned OCR runtime. Hupomnema terms are in PRO-LICENSE.txt.`nHupomnema advanced capabilities require a valid offline-signed license.`n" }
$readme | Set-Content (Join-Path $folder 'README.md') -Encoding UTF8
Copy-Verified $guidePath (Join-Path $folder 'README_core.md') $guideHash
# An explicit allowlist avoids importing docs, source trees, or browser/user data.
foreach ($relative in @('manifest.json', 'background.js', 'content.js')) {
    $source = Join-Path (Join-Path $root 'extension') $relative
    Require-File $source
    Copy-Verified $source (Join-Path (Join-Path $folder 'extension') $relative) (Get-Sha256 $source)
}
foreach ($entry in $legalFiles) { Copy-Verified $entry.source (Join-Path $folder $entry.path) $entry.sha256 }
Copy-Verified $FrontendMetadataPath (Join-Path $folder 'frontend-build-variant.json') $metadataHash
foreach ($relative in $runtimeFiles) { Copy-Verified (Join-Path $OcrRuntimeDirectory $relative) (Join-Path (Join-Path $folder 'ocr-runtime') $relative) $runtimeHashes[$relative] }
$copiedProvenance = Verify-ExecutableSource (Join-Path $folder $executableName)
if ($copiedProvenance.exeSha256 -cne $exeHash -or ($copiedProvenance.identity | ConvertTo-Json -Compress) -cne ($provenance.identity | ConvertTo-Json -Compress)) { throw 'Source or executable changed during package copy.' }
$coreState = Get-SourceState $root $CoreRevision
$proState = if ($Edition -eq 'pro') { Get-SourceState $assemblyRoot $ProRevision } else { $null }
if ($coreState.sourceSha256 -cne $provenance.identity.coreSourceSha256 -or ($Edition -eq 'pro' -and $proState.sourceSha256 -cne $provenance.identity.assemblySourceSha256)) { throw 'Source snapshot changed before BUILD.json creation.' }
$build = [ordered]@{
    schemaVersion = 2; version = $version; productName = $productName; edition = $Edition; configuration = 'release (unsigned)'
    executable = [ordered]@{ path = $executableName; sha256 = $exeHash }
    core = $coreState; pro = $proState
    identity = $provenance.identity; provenance = [ordered]@{ schemaVersion = 2; verification = 'actual-executable-build-info-and-current-source'; exeSha256 = $exeHash }
    features = @($frontend.features); featuresScope = 'frontend'; cargoFeatures = $cargoFeatures
    frontend = [ordered]@{ variant = $frontend.edition; metadataPath = 'frontend-build-variant.json'; metadataSha256 = $metadataHash; metadata = $frontend }
    versionConfigSha256 = Get-Sha256 $VersionConfigPath
    licenses = @($legalFiles | ForEach-Object { [ordered]@{ path = $_.path; sha256 = $_.sha256 } })
    ocr = if ($Edition -eq 'pro') { [ordered]@{ manifestSha256 = $manifestHash; engine = $manifest.engine; files = $runtimeFiles.Count } } else { $null }
}
$build | ConvertTo-Json -Depth 15 | Set-Content (Join-Path $folder 'BUILD.json') -Encoding UTF8
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($folder, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$finalProvenance = Verify-ExecutableSource (Join-Path $folder $executableName)
if ((Get-Sha256 (Join-Path $folder 'frontend-build-variant.json')) -cne $metadataHash) { throw 'Packaged frontend manifest changed during ZIP creation.' }
if ((Get-Sha256 (Join-Path $folder 'README_core.md')) -cne $guideHash) { throw 'Packaged usage guide changed during ZIP creation.' }
foreach ($entry in $legalFiles) { if ((Get-Sha256 (Join-Path $folder $entry.path)) -cne $entry.sha256) { throw 'Packaged legal input changed during ZIP creation.' } }
foreach ($relative in $runtimeFiles) { if ((Get-Sha256 (Join-Path (Join-Path $folder 'ocr-runtime') $relative)) -cne $runtimeHashes[$relative]) { throw 'Packaged OCR input changed during ZIP creation.' } }
if ($finalProvenance.exeSha256 -cne $exeHash -or (Get-Sha256 $ExePath) -cne $exeHash -or ($finalProvenance.identity | ConvertTo-Json -Compress) -cne ($provenance.identity | ConvertTo-Json -Compress)) {
    Remove-Item -LiteralPath $zip -Force
    throw 'Source or executable changed while creating ZIP; no release checksum was produced.'
}
$zipHash = Get-Sha256 $zip
"$zipHash  $name.zip" | Set-Content $checksums -Encoding ASCII
Write-Output "Portable ZIP: $zip"
Write-Output "Checksum: $checksums"
} catch {
    foreach ($failedOutput in @($zip, $checksums, $folder)) {
        if (Test-Path -LiteralPath $failedOutput) { Remove-Item -LiteralPath $failedOutput -Recurse -Force }
    }
    throw
}
