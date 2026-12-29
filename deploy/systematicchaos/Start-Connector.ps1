#Requires -Version 7
<#
.SYNOPSIS
  Runs the multi-google connector in HTTP mode. Launched by the "multi-google-connector" Scheduled Task.
.DESCRIPTION
  The Funnel is on only while this connector is the process listening on its port:
  1. Removes this connector's Funnel mount and ends its old node, if a crash or a stopped task left them.
  2. Starts node; once node itself owns the listening socket on 127.0.0.1:<port>, publishes it with Funnel.
  3. When node exits (any code), removes the mount again, then exits with node's code so the task's
     restart-on-failure applies. No other process can be served unauthenticated in the restart window.
  The store key: read from store.key.dpapi beside the store (see Move-StoreKey.ps1) and given to the node
  child only. Without that file, or if it cannot be decrypted, node inherits MULTI_GOOGLE_STORE_KEY as before.
  Port comes from MULTI_GOOGLE_PORT (default 47887); generic PORT is ignored.
  A second connector passes -ConfigDir, -Port, -PublicPath and -AllowedEmails, which replace the User variables for
  this process only: its config, store, key, logs and audit file all sit in -ConfigDir.
  Logs: connector.log in %USERPROFILE%\.config\multi-google-mcp or -ConfigDir (startup lines only; the server logs no secrets).
#>
param(
  [string]$RepoPath = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
  [string]$ConfigDir,
  [int]$Port,
  # '/family' publishes at https://<node>/family instead of the host's root.
  [ValidatePattern('^(/[a-z0-9-]+)?$')][string]$PublicPath = '',
  [string]$AllowedEmails,
  # Windows-only key calls (Get-StoreKeyOps); tests replace them.
  [hashtable]$StoreKeyOps
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'FunnelMount.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'StoreKey.psm1') -Force
$logDir = Join-Path $env:USERPROFILE '.config\multi-google-mcp'
if ($ConfigDir) {
  if (-not $Port -or -not $PublicPath -or -not $AllowedEmails) { throw '-ConfigDir also needs -Port, -PublicPath and -AllowedEmails.' }
  $logDir = $ConfigDir
  $env:MULTI_GOOGLE_CONFIG = Join-Path $ConfigDir 'config.json'
  $env:MULTI_GOOGLE_STORE = Join-Path $ConfigDir 'store.enc'
  $env:MULTI_GOOGLE_AUDIT_LOG = Join-Path $ConfigDir 'audit.log'
  $env:MULTI_GOOGLE_PORT = [string]$Port
  $env:MULTI_GOOGLE_PUBLIC_BASE_URL = ([string]$env:MULTI_GOOGLE_PUBLIC_BASE_URL).TrimEnd('/') + $PublicPath
  $env:ALLOWED_EMAILS = $AllowedEmails
}
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir 'connector.log'
function Write-Log([string]$m) { Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) [start-connector] $m" }

$port = if ($env:MULTI_GOOGLE_PORT) { [int]$env:MULTI_GOOGLE_PORT } else { 47887 }
$env:MULTI_GOOGLE_PORT = [string]$port
$env:MCP_TRANSPORT = 'http'

if (Disable-ConnectorFunnel $port $PublicPath) { Write-Log 'removed a stale funnel mount before start' }

$cleared = Stop-LeftoverConnector $port $log
if ($cleared) { Write-Log $cleared }

Set-Location -LiteralPath $RepoPath
$node = (Get-Command node).Source
$fileKey = $null
try { $fileKey = Read-StoreKeyFile (Get-StoreKeyPath) $StoreKeyOps }
catch { Write-Log "store key file unreadable, falling back to the environment variable: $($_.Exception.Message)" }
if ($fileKey) {
  $env:MULTI_GOOGLE_STORE_KEY = $fileKey
  Write-Log 'store key from the protected file'
}
$proc = Start-Process -FilePath $node -ArgumentList @((Join-Path $RepoPath 'dist\index.js'), '--http') `
  -WorkingDirectory $RepoPath -NoNewWindow -PassThru `
  -RedirectStandardError (Join-Path $logDir 'connector.stderr.log') -RedirectStandardOutput (Join-Path $logDir 'connector.stdout.log')
# node has its copy; nothing this wrapper starts later (tailscale) needs one.
$env:MULTI_GOOGLE_STORE_KEY = $null
$fileKey = $null
$null = $proc.Handle # cache the handle so ExitCode is readable after exit

$funnelOn = $false
try {
  # Publish only once node itself listens on the port (never another process that grabbed it).
  $deadline = (Get-Date).AddSeconds(60)
  while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
    $owner = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -First 1 -ExpandProperty OwningProcess
    if ($owner -eq $proc.Id) {
      Enable-ConnectorFunnel $port $PublicPath
      $funnelOn = $true
      Write-Log "listening on 127.0.0.1:$port (pid $($proc.Id)); funnel on"
      break
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $funnelOn -and -not $proc.HasExited) {
    Write-Log "node did not listen on 127.0.0.1:$port within 60 s; stopping it"
    Stop-Process -Id $proc.Id -Force
  }
  $proc.WaitForExit()
} finally {
  if (Disable-ConnectorFunnel $port $PublicPath) { Write-Log 'funnel off' }
}
$code = if ($funnelOn) { $proc.ExitCode } else { [Math]::Max(1, $proc.ExitCode) }
Write-Log "node exited with $($proc.ExitCode)"
exit $code
