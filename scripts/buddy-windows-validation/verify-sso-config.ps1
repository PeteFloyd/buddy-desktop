# Validate the real one-click import without printing configuration values or Windows identities.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$path = Join-Path ([Environment]::GetFolderPath('ApplicationData')) '山桥AI平台\sso-client.env'
if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'SSO companion configuration was not imported to ApplicationData.' }
$acl = Get-Acl -LiteralPath $path
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (-not $acl.AreAccessRulesProtected) { throw 'SSO companion configuration still inherits filesystem permissions.' }
$allowed = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
if ($allowed.Count -ne 1 -or $allowed[0].IdentityReference.Value -ne $sid.Value -or
    $allowed[0].IsInherited -or ($allowed[0].FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) {
    throw 'SSO companion configuration is not restricted to the current Windows user.'
}
@{ target = '%APPDATA%\山桥AI平台\sso-client.env'; imported = $true; acl_protected = $true; current_user_only = $true } | ConvertTo-Json -Compress
