[CmdletBinding()]
param(
    [string]$Printer,
    [string]$Paper,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$setup = Join-Path (Split-Path -Parent $PSScriptRoot) 'OzonLabelAutoPrint-Setup.exe'
if (-not (Test-Path -LiteralPath $setup)) {
    & (Join-Path $PSScriptRoot 'Build-Setup.ps1')
}

$setupArguments = @('--quiet')
if ($Uninstall) { $setupArguments += '--uninstall' }
if ($Printer) { $setupArguments += @('--printer', $Printer) }
if ($Paper) { $setupArguments += @('--paper', $Paper) }
& $setup @setupArguments | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'OzonLabelAutoPrint-Setup.exe failed.' }
if ($Uninstall) {
    Write-Output 'Windows print host removed.'
} else {
    Write-Output 'Windows print host installed. Reload the extension on chrome://extensions.'
}
