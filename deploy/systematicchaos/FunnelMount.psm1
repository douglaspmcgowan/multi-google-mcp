#Requires -Version 7
<#
  Funnel helpers shared by the installer, the start wrapper and the uninstaller. They touch only one connector's own
  https:443 mounts, and only while those proxy to its loopback port, so any other serve or funnel configuration on the
  node is left alone. Removal uses `tailscale funnel --https=443 --set-path=<mount> off`, which deletes that one
  handler (tailscale cmd/tailscale/cli/serve_v2.go removeWebServe).
  -PublicPath '' is the connector at "/"; a path such as '/family' is a second connector on the same host.
#>

function Get-ConnectorTarget([int]$Port) { "http://127.0.0.1:$Port" }

function Get-ConnectorMounts([int]$Port, [string]$PublicPath) {
  <# Mount -> proxy target. Tailscale strips the mount from the request, so a target that needs it repeats it. The two
     discovery documents of a connector under a path live at the host's root (RFC 8414 3.1, RFC 9728 3.1). #>
  $target = Get-ConnectorTarget $Port
  if (-not $PublicPath) { return [ordered]@{ '/' = $target } }
  $mounts = [ordered]@{}
  foreach ($doc in 'oauth-protected-resource', 'oauth-authorization-server') {
    $mounts["/.well-known/$doc$PublicPath"] = "$target/.well-known/$doc$PublicPath"
  }
  $mounts[$PublicPath] = $target
  $mounts
}

function Get-FunnelProxy([string]$Mount = '/') {
  <# The proxy target of one https:443 handler on this node, or $null. #>
  $json = tailscale serve status --json 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $json) { return $null }
  $cfg = $json | ConvertFrom-Json -AsHashtable
  if (-not $cfg -or -not $cfg.ContainsKey('Web') -or -not $cfg.Web) { return $null }
  foreach ($hp in $cfg.Web.Keys) {
    if ($hp -notmatch ':443$') { continue }
    $handlers = $cfg.Web[$hp].Handlers
    if ($handlers -and $handlers.ContainsKey($Mount)) { return [string]$handlers[$Mount].Proxy }
  }
  return $null
}

function Enable-ConnectorFunnel([int]$Port, [string]$PublicPath) {
  <# Publishes 127.0.0.1:<Port> on https:443. Refuses when a mount it needs already serves something else. #>
  $mounts = Get-ConnectorMounts $Port $PublicPath
  foreach ($m in $mounts.Keys) {
    $current = Get-FunnelProxy $m
    if ($current -and $current.TrimEnd('/') -ne $mounts[$m]) {
      throw "https:443 $m already serves $current; not replacing it. Remove that mount or pick another node."
    }
  }
  foreach ($m in $mounts.Keys) {
    tailscale funnel --bg --https=443 --set-path=$m $mounts[$m] | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'tailscale funnel failed. Enable Funnel for this node in the Tailscale admin console (deploy/README.md step 1).' }
  }
}

function Disable-ConnectorFunnel([int]$Port, [string]$PublicPath) {
  <# Removes this connector's https:443 mounts, each only while it proxies to its port. Returns $true when one was removed. #>
  $removed = $false
  $mounts = Get-ConnectorMounts $Port $PublicPath
  foreach ($m in $mounts.Keys) {
    $current = Get-FunnelProxy $m
    if (-not $current -or $current.TrimEnd('/') -ne $mounts[$m]) { continue }
    tailscale funnel --https=443 --set-path=$m off | Out-Null
    if ($LASTEXITCODE -eq 0) { $removed = $true }
  }
  return $removed
}

# A stopped task can leave its node running and holding the port, so no new one can start. Ends that node, and
# only that: a node process whose id is the last one the log says was listening here. Returns what it did.
function Stop-LeftoverConnector([int]$Port, [string]$Log) {
  $holder = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty OwningProcess
  if (-not $holder) { return }
  $name = (Get-Process -Id $holder -ErrorAction SilentlyContinue).ProcessName
  $last = Select-String -LiteralPath $Log -Pattern "listening on 127\.0\.0\.1:$Port \(pid (\d+)\)" -ErrorAction SilentlyContinue | Select-Object -Last 1
  if ($name -ne 'node' -or -not $last -or [int]$last.Matches[0].Groups[1].Value -ne $holder) {
    return "port $Port is held by $name (pid $holder), not this connector; left alone"
  }
  try {
    Stop-Process -Id $holder -Force -ErrorAction Stop
    Wait-Process -Id $holder -Timeout 10 -ErrorAction SilentlyContinue
    "ended the leftover connector (pid $holder)"
  } catch { "could not end the leftover connector (pid $holder): $($_.Exception.Message)" }
}

Export-ModuleMember -Function Stop-LeftoverConnector, Get-FunnelProxy, Enable-ConnectorFunnel, Disable-ConnectorFunnel
