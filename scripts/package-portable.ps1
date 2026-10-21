param([Parameter(Mandatory = $true)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version
$exe = Join-Path $root 'src-tauri\target\release\select2ai-tauri.exe'
if (-not (Test-Path $exe)) { throw 'Build the release executable first.' }
$productVersion = (Get-Item $exe).VersionInfo.ProductVersion
if ($productVersion -ne $version) { throw "Rebuild release: executable version '$productVersion' does not match '$version'." }
$revision = git -C $root rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw 'Cannot determine source revision.' }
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
$exeHash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLowerInvariant()
@("Version: $version", "Source revision: $revision", "Executable SHA256: $exeHash") |
    Set-Content (Join-Path $folder 'BUILD.txt') -Encoding UTF8
Compress-Archive -Path $folder -DestinationPath $zip
$zipHash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
"$zipHash  $name.zip" | Set-Content $checksums -Encoding ASCII
Write-Output "Portable ZIP: $zip"
Write-Output "Checksum: $checksums"
