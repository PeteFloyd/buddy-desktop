# Private installer only. No authentication parameters cross the process command line.
param([Parameter(Mandatory)][ValidateSet('Prepare','Publish')][string]$Action,
      [Parameter(Mandatory)][string]$Stage,
      [string]$Node)
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function New-PrivateAcl([bool]$Directory) {
    if ($Directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow')
    }
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $acl.AddAccessRule($rule)
    return $acl
}
function Assert-Regular([string]$Path) {
    if (([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }
}
try {
    if ($Action -eq 'Prepare') {
        if (Test-Path -LiteralPath $Stage) { throw 'stage exists' }
        [void][IO.Directory]::CreateDirectory($Stage, (New-PrivateAcl $true))
        Assert-Regular $Stage
        exit 0
    }
    $source = Join-Path $Stage 'config'
    $profile = Join-Path ([Environment]::GetFolderPath('ApplicationData')) '山桥AI平台'
    [void][IO.Directory]::CreateDirectory($profile)
    Assert-Regular $profile
    $destination = Join-Path $profile 'sso-client.env'
    $validator = Join-Path $PSScriptRoot 'private-sso-config.mjs'
    if (-not [IO.File]::Exists($Node)) { throw 'bundled runtime unavailable' }
    Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
    $acl = New-PrivateAcl $false
    $replace = Test-Path -LiteralPath $destination
    if ($replace) {
        Assert-Regular $destination
        & $Node $validator $destination
        if ($LASTEXITCODE -eq 0) {
            Set-Acl -LiteralPath $destination -AclObject $acl
            exit 0
        }
        if ($LASTEXITCODE -ne 1) { throw 'existing config unreadable' }
    }
    $temp = Join-Path $profile ('.sso-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $file = [IO.FileStream]::new($temp, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough, $acl)
    try {
        $inputFile = [IO.File]::OpenRead($source)
        try { $inputFile.CopyTo($file) } finally { $inputFile.Dispose() }
        $file.Flush($true)
    } finally { $file.Dispose() }
    & $Node $validator $temp
    if ($LASTEXITCODE -ne 0) { throw 'invalid package config' }
    # Move the private DACL with the file. File.Replace would inherit the replaced file's ACL.
    Add-Type -Name 'PrivateConfig' -Namespace Shanqiao -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
public static extern bool MoveFileEx(string src, string dst, int flags);
'@
    $flags = 8
    if ($replace) { $flags = $flags -bor 1 }
    if (-not [Shanqiao.PrivateConfig]::MoveFileEx($temp, $destination, $flags)) { throw 'config publish failed' }
    exit 0
} catch {
    exit 2
} finally {
    if ($temp -and [IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
}
