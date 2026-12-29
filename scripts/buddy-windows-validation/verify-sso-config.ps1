# Exercise an explicit extra ACL grant, then verify import and backup without printing identities or values.
[CmdletBinding()]
param([ValidateSet('seed', 'verify', 'installed')][string] $Action = 'verify')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$appData = [Environment]::GetFolderPath('ApplicationData')
$directory = Join-Path $appData '山桥AI平台'
$path = Join-Path $directory 'sso-client.env'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$oldContent = "SSO_DESKTOP_DIRECT_DEMO=0`r`n# synthetic-existing-config`r`n"
function Test-CurrentUserOnlyAcl([string] $File) {
    $acl = Get-Acl -LiteralPath $File
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    return ($acl.AreAccessRulesProtected -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $sid.Value -and
        $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $sid.Value -and $rules[0].AccessControlType -eq 'Allow' -and
        -not $rules[0].IsInherited -and ($rules[0].FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl)
}
if ($Action -eq 'seed') {
    if (-not $env:VALIDATION_ROOT -or -not [string]::Equals($appData, (Join-Path $env:VALIDATION_ROOT 'user\Roaming'), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The weak-permission fixture may only be created in the redirected validation ApplicationData.'
    }
    if (Test-Path -LiteralPath $path) { throw 'The synthetic old SSO file must not replace existing data.' }
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    [IO.File]::WriteAllText($path, $oldContent, [Text.UTF8Encoding]::new($false))
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false); $acl.SetOwner($sid)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    $other = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($other, 'Read', 'Allow'))
    Set-Acl -LiteralPath $path -AclObject $acl
    $rules = @((Get-Acl -LiteralPath $path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $extra = @($rules | Where-Object { $_.IdentityReference.Value -eq $other.Value -and $_.AccessControlType -eq 'Allow' -and -not $_.IsInherited })
    if ($extra.Count -ne 1 -or (Test-CurrentUserOnlyAcl $path)) { throw 'The explicit extra-grant counterexample was not established.' }
    @{ synthetic_old_file = $true; explicit_other_allow = $true; current_user_only = $false } | ConvertTo-Json -Compress
    exit
}
if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'SSO companion configuration was not imported to ApplicationData.' }
if (-not (Test-CurrentUserOnlyAcl $path)) { throw 'SSO companion configuration is not restricted to the current Windows user.' }
if ($Action -eq 'installed') {
    $backups = @(Get-ChildItem -LiteralPath $directory -Filter 'sso-client.env.before-*' -File)
    $pending = @(Get-ChildItem -LiteralPath $directory -Filter '.sso-*.tmp' -File)
    if ($backups.Count -ne 0 -or $pending.Count -ne 0) { throw 'Internal installation left companion backups or unpublished configuration files.' }
    @{ target = '%APPDATA%\山桥AI平台\sso-client.env'; installer_published = $true; companion_imported = $false; acl_protected = $true; current_user_only = $true } | ConvertTo-Json -Compress
    exit
}
$backups = @(Get-ChildItem -LiteralPath $directory -Filter 'sso-client.env.before-*' -File)
if ($backups.Count -ne 1) { throw 'The synthetic existing SSO configuration was not backed up exactly once.' }
if (-not (Test-CurrentUserOnlyAcl $backups[0].FullName)) { throw 'The SSO configuration backup retained extra permissions.' }
if ([IO.File]::ReadAllText($backups[0].FullName) -ne $oldContent) { throw 'The SSO configuration backup did not preserve the synthetic old contents.' }
@{ target = '%APPDATA%\山桥AI平台\sso-client.env'; imported = $true; acl_protected = $true; current_user_only = $true; backup_count = 1; backup_current_user_only = $true; backup_content_preserved = $true } | ConvertTo-Json -Compress
