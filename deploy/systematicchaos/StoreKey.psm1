#Requires -Version 7
<#
  The store key as a file beside the encrypted store: DPAPI LocalMachine, access list limited to the
  account that wrote it and SYSTEM. LocalMachine because the S4U task has no password, so user-scope
  protection and Credential Manager are not relied on. It lets any process that can READ the file
  decrypt it, so the access list is what keeps other accounts out. Nothing here prints a key.

  Every Windows-only call sits in Get-StoreKeyOps, which tests replace.
#>
$ErrorActionPreference = 'Stop'
$script:KeyName = 'MULTI_GOOGLE_STORE_KEY'

function Get-StoreKeyPath {
  <# store.key.dpapi beside the store (MULTI_GOOGLE_STORE, else the default store path). #>
  $dir = if ($env:MULTI_GOOGLE_STORE) { Split-Path -Parent $env:MULTI_GOOGLE_STORE }
  if (-not $dir) { $dir = Join-Path $env:USERPROFILE '.config' 'multi-google-mcp' }
  Join-Path $dir 'store.key.dpapi'
}

function Get-StoreKeyOps {
  @{
    Protect       = { param([byte[]]$Bytes)
      Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
      [System.Security.Cryptography.ProtectedData]::Protect($Bytes, $null, 'LocalMachine') }
    Unprotect     = { param([byte[]]$Bytes)
      Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
      [System.Security.Cryptography.ProtectedData]::Unprotect($Bytes, $null, 'LocalMachine') }
    # Replaces the access list: no inheritance, full control for the current account and SYSTEM only.
    Lock          = { param([string]$Path)
      $acl = [System.Security.AccessControl.FileSecurity]::new()
      $acl.SetAccessRuleProtection($true, $false)
      $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
      foreach ($sid in $owner, $system) {
        $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
      }
      [System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO.FileInfo]::new($Path), $acl) }
    GetUserVar    = { [Environment]::GetEnvironmentVariable($script:KeyName, 'User') }
    SetUserVar    = { param([string]$Value) [Environment]::SetEnvironmentVariable($script:KeyName, $Value, 'User') }
    # [NullString]::Value deletes the variable; $null would leave an empty one.
    RemoveUserVar = { [Environment]::SetEnvironmentVariable($script:KeyName, [NullString]::Value, 'User') }
  }
}

function Read-StoreKeyFile([string]$Path, [hashtable]$Ops) {
  <# The key from the protected file, or $null when there is no file. Throws when it cannot be decrypted. #>
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  if (-not $Ops) { $Ops = Get-StoreKeyOps }
  $plain = [byte[]](& $Ops.Unprotect ([System.IO.File]::ReadAllBytes($Path)))
  [System.Text.Encoding]::UTF8.GetString($plain)
}

function Write-StoreKeyFile([string]$Path, [string]$Key, [hashtable]$Ops) {
  <# Restricts an empty temp file first, then writes into it and renames it into place. #>
  if (-not $Ops) { $Ops = Get-StoreKeyOps }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
  $blob = [byte[]](& $Ops.Protect ([System.Text.Encoding]::UTF8.GetBytes($Key)))
  $tmp = "$Path.$PID.tmp"
  try {
    [System.IO.File]::WriteAllBytes($tmp, [byte[]]::new(0))
    & $Ops.Lock $tmp
    [System.IO.File]::WriteAllBytes($tmp, $blob)
    [System.IO.File]::Move($tmp, $Path, $true)
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  }
}

Export-ModuleMember -Function Get-StoreKeyPath, Get-StoreKeyOps, Read-StoreKeyFile, Write-StoreKeyFile
