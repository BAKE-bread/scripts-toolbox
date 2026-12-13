[CmdletBinding()]
param(
    [string] $Rcc = 'rcc',
    [string] $OutputPath = (Join-Path $PSScriptRoot 'xdown-sidebar-no-ads.qbtheme')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$rccExecutable = Get-Command -Name $Rcc -CommandType Application -ErrorAction Stop
$resourceFile = Join-Path $PSScriptRoot 'theme.qrc'
$outputFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)

& $rccExecutable.Source --format-version 1 --no-compress --binary $resourceFile -o $outputFile
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $outputFile -PathType Leaf)) {
    throw "Could not build the XDown theme (rcc exit code ${LASTEXITCODE})."
}

Get-Item -LiteralPath $outputFile
