#Requires -Version 7
<#
.SYNOPSIS
  Installs the multi-google remote connector on this Windows host (SYSTEMATICCHAOS). Idempotent; supports -WhatIf.
.DESCRIPTION
  1. Checks node, npm, tailscale, and that the store key exists: store.key.dpapi beside the store, or MULTI_GOOGLE_STORE_KEY in the
     User environment (presence only; the value is never read).
  2. npm ci + npm run build.
  3. Sets User env MULTI_GOOGLE_PUBLIC_BASE_URL (this node's Funnel URL), MULTI_GOOGLE_PORT, and MULTI_GOOGLE_SIGNIN_CLIENT_ID
     (the public id of the Google Web application client "Multi-Email Claude Connection"; it has no secret). No generic variable
     (PORT, PUBLIC_BASE_URL) is written: other dev servers read those, and one landing on the Funnel port would be served
     publicly without auth. Removes PORT / PUBLIC_BASE_URL User values that the previous installer version wrote
     (only when they still hold the values it wrote: PORT=8787, PUBLIC_BASE_URL=this node's Funnel URL).
  4. Registers Scheduled Task "multi-google-connector" as an S4U task (runs whether or not the user is signed in; no stored
     password): at logon, plus every 5 minutes, so it comes back on its own after a reboot with no one signed in;
     one instance at a time; restart every minute on failure; no time limit. Starts it. Start-Connector.ps1 turns the Funnel mount on only once
     node listens, and off whenever node exits.
  5. Prints the connector URL to paste into claude.ai Settings > Connectors.
  A second connector on the same node (deploy/README.md, A second connector) passes -PublicPath, -ConfigDir, -Port and
  -AllowedEmails. It gets its own store and key file in -ConfigDir and its own task, and changes no User variable:
  the first connector reads those.
  No password, autologon or stored credential is used or written.
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$RepoPath = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [int]$Port = 47887,
  [ValidatePattern('^(/[a-z0-9-]+)?$')][string]$PublicPath = '',
  [string]$ConfigDir,
  [string]$AllowedEmails,
  # S4U runs with no one signed in; Windows lets only an elevated shell register it. Interactive needs no elevation and
  # runs only while the user is signed in.
  [ValidateSet('S4U', 'Interactive')][string]$LogonMode = 'S4U',
  [string]$TaskName = ('multi-google-connector' + $PublicPath.Replace('/', '-')),
  # Public id (not a secret) of the Google Web application client that signs connector users in.
  [string]$SignInClientId = '307531147351-smh5oaqjhbsf64pmrc2ko4gjanno49bf.apps.googleusercontent.com'
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'FunnelMount.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'StoreKey.psm1') -Force

# Without -SignInClientId, keep a sign-in client id already in the User environment instead of the default.
$existingSignInClientId = [Environment]::GetEnvironmentVariable('MULTI_GOOGLE_SIGNIN_CLIENT_ID', 'User')
if (-not $PSBoundParameters.ContainsKey('SignInClientId') -and $existingSignInClientId) {
  $SignInClientId = $existingSignInClientId
}

foreach ($cmd in 'node', 'npm', 'tailscale') {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd is not on PATH." }
}
$userEnvNames = (Get-Item 'HKCU:\Environment').GetValueNames()
if ($PublicPath) {
  if (-not $ConfigDir -or -not $AllowedEmails -or -not $PSBoundParameters.ContainsKey('Port')) { throw '-PublicPath also needs -ConfigDir, -AllowedEmails and -Port.' }
  if (-not (Test-Path -LiteralPath (Join-Path $ConfigDir 'config.json') -PathType Leaf)) { throw "No config.json in $ConfigDir. Sign the accounts in first." }
  foreach ($name in 'MULTI_GOOGLE_PUBLIC_BASE_URL', 'MULTI_GOOGLE_SIGNIN_CLIENT_ID') {
    if ($userEnvNames -notcontains $name) { throw "$name is not in the User environment. Install the first connector before a second one." }
  }
} elseif ($userEnvNames -notcontains 'MULTI_GOOGLE_STORE_KEY' -and -not (Test-Path -LiteralPath (Get-StoreKeyPath) -PathType Leaf)) {
  throw "No store key: neither $(Get-StoreKeyPath) nor MULTI_GOOGLE_STORE_KEY in the User environment. Run 'npm run store:keygen' then 'npm run store:migrate' in $RepoPath first."
}
if (-not $PublicPath -and $userEnvNames -notcontains 'ALLOWED_EMAILS') {
  Write-Warning "ALLOWED_EMAILS is not set in the User environment: the connector will refuse every sign-in until it is (see deploy/README.md)."
}

$status = tailscale status --json | ConvertFrom-Json
$dnsName = ([string]$status.Self.DNSName).TrimEnd('.')
if (-not $dnsName) { throw 'Could not read this node''s Tailscale DNS name (is Tailscale logged in?).' }
$publicBaseUrl = "https://$dnsName"

$rootProxy = if (-not $PublicPath) { Get-FunnelProxy }
$legacyTarget = 'http://127.0.0.1:8787'
if ($rootProxy -and $rootProxy.TrimEnd('/') -notin @("http://127.0.0.1:$Port", $legacyTarget)) {
  throw "https:443 / already serves $rootProxy; not replacing it."
}

if ($PSCmdlet.ShouldProcess($RepoPath, 'npm ci; npm run build')) {
  Push-Location -LiteralPath $RepoPath
  try {
    npm ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }
  } finally { Pop-Location }
}

if (-not $PublicPath -and $PSCmdlet.ShouldProcess('User environment', "Set MULTI_GOOGLE_PUBLIC_BASE_URL=$publicBaseUrl, MULTI_GOOGLE_PORT=$Port, MULTI_GOOGLE_SIGNIN_CLIENT_ID=$SignInClientId")) {
  [Environment]::SetEnvironmentVariable('MULTI_GOOGLE_PUBLIC_BASE_URL', $publicBaseUrl, 'User')
  [Environment]::SetEnvironmentVariable('MULTI_GOOGLE_PORT', [string]$Port, 'User')
  [Environment]::SetEnvironmentVariable('MULTI_GOOGLE_SIGNIN_CLIENT_ID', $SignInClientId, 'User')
}

# Previous version wrote generic PORT / PUBLIC_BASE_URL. Remove them only if they still hold its values.
$legacy = if ($PublicPath) { @{} } else { @{ PORT = '8787'; PUBLIC_BASE_URL = $publicBaseUrl } }
foreach ($name in $legacy.Keys) {
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if ($null -ne $value -and $value -eq $legacy[$name]) {
    if ($PSCmdlet.ShouldProcess("User environment $name", 'Remove value written by the previous installer')) {
      [Environment]::SetEnvironmentVariable($name, $null, 'User')
    }
  } elseif ($null -ne $value) {
    Write-Warning "User env $name is set to a value this installer did not write; left unchanged. The connector ignores it."
  }
}

# Previous version published 127.0.0.1:8787; drop that mount (the start wrapper publishes the new port).
if ($rootProxy -and $rootProxy.TrimEnd('/') -eq $legacyTarget) {
  if ($PSCmdlet.ShouldProcess('https:443 /', "Remove legacy funnel mount $legacyTarget")) { [void](Disable-ConnectorFunnel 8787) }
}

$startArgs = "-RepoPath `"$RepoPath`""
if ($PublicPath) {
  $startArgs += " -ConfigDir `"$ConfigDir`" -Port $Port -PublicPath $PublicPath -AllowedEmails `"$AllowedEmails`""
  if ($PSCmdlet.ShouldProcess($ConfigDir, 'Create the store key file if missing; copy config.json into the encrypted store')) {
    $keyFile = Join-Path $ConfigDir 'store.key.dpapi'
    if (-not (Test-Path -LiteralPath $keyFile -PathType Leaf)) {
      Write-StoreKeyFile $keyFile ([Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)))
    }
    # This process only. An inherited key would win over the key file, and it is the first connector's.
    $env:MULTI_GOOGLE_STORE_KEY = $null
    $env:MULTI_GOOGLE_CONFIG = Join-Path $ConfigDir 'config.json'
    $env:MULTI_GOOGLE_STORE = Join-Path $ConfigDir 'store.enc'
    npm --prefix $RepoPath run store:migrate
    if ($LASTEXITCODE -ne 0) { throw 'store:migrate failed' }
  }
  $publicBaseUrl += $PublicPath
}

$pwsh = (Get-Command pwsh).Source
$startScript = Join-Path $PSScriptRoot 'Start-Connector.ps1'
# Account name as Windows resolves it. "$env:USERDOMAIN\$env:USERNAME" is WORKGROUP\<user> on a non-domain
# (Microsoft-account) login, which Register-ScheduledTask cannot map to a SID.
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($PSCmdlet.ShouldProcess($TaskName, "Register Scheduled Task ($LogonMode; at logon and every 5 min; restart on failure)")) {
  $run = "-NoProfile -NonInteractive -WindowStyle Hidden -File `"$startScript`" $startArgs"
  $action = if ($LogonMode -eq 'S4U') {
    New-ScheduledTaskAction -Execute $pwsh -Argument $run -WorkingDirectory $RepoPath
  } else {
    # On the desktop a console program opens a window; conhost --headless gives it a console without one.
    New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument "--headless `"$pwsh`" $run" -WorkingDirectory $RepoPath
  }
  # An Interactive task never starts after a reboot until someone signs in (2026-11-25 outage). S4U runs with no one
  # signed in and needs no stored password; the 5-minute repetition (IgnoreNew) restarts it after a
  # reboot or a kill, since a boot trigger would need elevation.
  $trigger = @(
    (New-ScheduledTaskTrigger -AtLogOn -User $user),
    (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5))
  )
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType $LogonMode -RunLevel Limited
  # Task Scheduler defaults to 7 (below normal). On 2026-12-28 the server ran that way with 12 of 131 MB in RAM and hung for up to 38 s.
  $settings = New-ScheduledTaskSettingsSet -Priority 4 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force -ErrorAction Stop | Out-Null
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  # The task inherits the User environment written above.
  Start-ScheduledTask -TaskName $TaskName
}

Write-Host ''
Write-Host "Connector URL (claude.ai > Settings > Connectors > Add custom connector):"
Write-Host "  $publicBaseUrl/mcp"
Write-Host "Sign-in Google client must list this redirect URI (Google Cloud console, client 'Multi-Email Claude Connection'):"
Write-Host "  $publicBaseUrl/oauth/google/callback"
Write-Host "After adding the connector, approve it on this host (deploy/README.md step 7)."
