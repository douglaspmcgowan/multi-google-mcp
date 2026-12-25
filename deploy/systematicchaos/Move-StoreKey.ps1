#Requires -Version 7
<#
.SYNOPSIS
  Moves MULTI_GOOGLE_STORE_KEY from the Windows User environment into a protected file beside the store.
.DESCRIPTION
  Without -Execute it only says what it would do. With -Execute: writes the file, reads it back, compares
  in memory, and only then removes the User variable. A failed read-back keeps the variable.
  -Undo (also needs -Execute) puts the variable back, checks it, then deletes the file.
  Run it as the account that runs the connector task. Never prints the key.
.PARAMETER KeyFile
  Default: store.key.dpapi beside the store.
.PARAMETER Ops
  The Windows-only calls (Get-StoreKeyOps); tests replace them.
#>
[CmdletBinding()]
param(
  [switch]$Execute,
  [switch]$Undo,
  [string]$KeyFile,
  [hashtable]$Ops
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'StoreKey.psm1') -Force
if (-not $KeyFile) { $KeyFile = Get-StoreKeyPath }
if (-not $Ops) { $Ops = Get-StoreKeyOps }
$name = 'MULTI_GOOGLE_STORE_KEY'
$var = [string](& $Ops.GetUserVar)
$hasFile = Test-Path -LiteralPath $KeyFile -PathType Leaf

if ($Undo) {
  if (-not $hasFile) {
    if ($var) { Write-Host "Nothing to undo: $name is in the User environment and there is no $KeyFile."; return }
    throw "Nothing to restore from: no $KeyFile and no $name in the User environment."
  }
  $key = Read-StoreKeyFile $KeyFile $Ops
  if ($var -and $var -cne $key) { throw "$name and $KeyFile hold different keys; neither was changed." }
  if (-not $Execute) { Write-Host "Preview: would set $name in the User environment from $KeyFile, check it, then delete the file. Add -Execute to do it."; return }
  & $Ops.SetUserVar $key
  if ([string](& $Ops.GetUserVar) -cne $key) { throw "$name did not read back as written; $KeyFile was kept." }
  Remove-Item -LiteralPath $KeyFile -Force
  Write-Host "$name restored to the User environment; $KeyFile deleted."
  return
}

if (-not $var) {
  if ($hasFile) {
    $null = Read-StoreKeyFile $KeyFile $Ops
    Write-Host "Already moved: $KeyFile is readable and $name is not in the User environment."
    return
  }
  throw "Nothing to move: $name is not in the User environment and there is no $KeyFile."
}
if ($hasFile -and (Read-StoreKeyFile $KeyFile $Ops) -cne $var) { throw "$KeyFile already holds a different key than $name; neither was changed." }
if (-not $Execute) {
  Write-Host "Preview: would write $KeyFile (DPAPI LocalMachine; this account and SYSTEM only), read it back, then remove $name from the User environment. Add -Execute to do it."
  return
}
if (-not $hasFile) {
  Write-StoreKeyFile $KeyFile $var $Ops
  $back = $null
  $why = 'the file does not match the variable'
  try { $back = Read-StoreKeyFile $KeyFile $Ops } catch { $why = $_.Exception.Message }
  if ($back -cne $var) {
    Remove-Item -LiteralPath $KeyFile -Force
    throw "Read-back failed ($why). $name was kept and the file removed."
  }
}
& $Ops.RemoveUserVar
if ($null -ne (& $Ops.GetUserVar)) { throw "$name is still in the User environment; $KeyFile was kept." }
Write-Host "Moved: $KeyFile written and checked; $name removed from the User environment."
Write-Host 'Programs already running keep their copy until restarted: sign out or reboot.'
