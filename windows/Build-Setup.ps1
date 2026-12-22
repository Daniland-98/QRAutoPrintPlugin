$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$extension = Join-Path $project 'extension'
$manifest = Get-Content -LiteralPath (Join-Path $extension 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$setupSource = Join-Path $PSScriptRoot 'Setup.cs'
$versionAttribute = 'AssemblyFileVersion("' + $manifest.version + '.0")'
if (-not (Get-Content -LiteralPath $setupSource -Raw -Encoding UTF8).Contains($versionAttribute)) {
    throw 'The setup file version must match the extension version.'
}
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    $framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319'
    $compiler = Join-Path $framework 'csc.exe'
}

$metadata = Join-Path $env:WINDIR 'System32\WinMetadata'
$references = @(
    '/r:System.Drawing.dll'
    '/r:System.Management.dll'
    '/r:System.Net.Http.dll'
    '/r:System.Security.dll'
    '/r:System.Windows.Forms.dll'
    '/r:System.Web.Extensions.dll'
    "/r:$framework\System.Runtime.dll"
    "/r:$framework\System.Runtime.WindowsRuntime.dll"
    "/r:$metadata\Windows.Data.winmd"
    "/r:$metadata\Windows.Storage.winmd"
    "/r:$metadata\Windows.Foundation.winmd"
    "/r:$metadata\Windows.UI.winmd"
)

$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path.TrimEnd('\')
$temp = Join-Path $tempRoot ('OzonLabelAutoPrint-build-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $temp
try {
    $hostExe = Join-Path $temp 'PrintHost.exe'
    & $compiler /nologo /target:exe /optimize+ /codepage:65001 "/out:$hostExe" @references (Join-Path $PSScriptRoot 'PrintHost.cs') (Join-Path $PSScriptRoot 'ChromePrintPreferences.cs') (Join-Path $PSScriptRoot 'WbApi.cs')
    if ($LASTEXITCODE -ne 0) { throw 'The Windows print host could not be built.' }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = Join-Path $temp 'extension.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($extension, $zip)

    $setup = Join-Path $project 'QRAutoPrintPlugin-Setup.exe'
    & $compiler /nologo /target:winexe /optimize+ /codepage:65001 "/out:$setup" /r:System.Windows.Forms.dll /r:System.IO.Compression.dll /r:System.Web.Extensions.dll "/resource:$hostExe,PrintHost.exe" "/resource:$zip,extension.zip" $setupSource
    if ($LASTEXITCODE -ne 0) { throw 'The setup executable could not be built.' }
    Write-Output $setup
} finally {
    $resolved = (Resolve-Path -LiteralPath $temp).Path
    if ([IO.Path]::GetDirectoryName($resolved) -eq $tempRoot -and [IO.Path]::GetFileName($resolved) -like 'OzonLabelAutoPrint-build-*') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
