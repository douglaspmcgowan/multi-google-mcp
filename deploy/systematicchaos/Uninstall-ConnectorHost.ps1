#Requires -Version 7
<#
.SYNOPSIS
  Stops and removes the multi-google connector host: the Scheduled Task and this connector's Funnel mounts
  (https:443, only while they proxy to the connector's port; other serve/funnel config is untouched).
  A second connector: -PublicPath /family -Port <its port>.
  Leaves the encrypted store, the store key (file or MULTI_GOOGLE_STORE_KEY) and config.json in place. Supports -WhatIf.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [ValidatePattern('^(/[a-z0-9-]+)?$')][string]$PublicPath = '',
  [string]$TaskName = ('multi-google-connector' + $PublicPath.Replace('/', '-')),
  [int]$Port = $(if ([Environment]::GetEnvironmentVariable('MULTI_GOOGLE_PORT', 'User')) { [int][Environment]::GetEnvironmentVariable('MULTI_GOOGLE_PORT', 'User') } else { 47887 })
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'FunnelMount.psm1') -Force
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  if ($PSCmdlet.ShouldProcess($TaskName, 'Stop and unregister Scheduled Task')) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
} else {
  Write-Host "Scheduled Task $TaskName not present."
}
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
  if ($PSCmdlet.ShouldProcess("https:443 $PublicPath/ -> http://127.0.0.1:$Port", 'Remove this connector''s funnel mount')) {
    if (Disable-ConnectorFunnel $Port $PublicPath) { Write-Host 'Funnel mount removed.' }
    else { Write-Host "No funnel mount for http://127.0.0.1:$Port; other serve config left as is." }
  }
}
Write-Host 'Connector host removed. The encrypted store and keys were left untouched.'
