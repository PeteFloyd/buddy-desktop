$ErrorActionPreference = 'Stop'
$dir = Join-Path ([Environment]::GetFolderPath('ApplicationData')) '山桥AI平台'
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$dest = Join-Path $dir 'sso-client.env'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = [Security.AccessControl.FileSecurity]::new(); $acl.SetAccessRuleProtection($true, $false); $acl.SetOwner($sid)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
if (Test-Path -LiteralPath $dest) { $backup = $dest + '.before-' + (Get-Date -Format 'yyyyMMddHHmmss'); Copy-Item -LiteralPath $dest -Destination $backup; Set-Acl -LiteralPath $backup -AclObject $acl }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'sso-client.env') -Destination $dest -Force
Set-Acl -LiteralPath $dest -AclObject $acl
Write-Host '内测认证配置已导入。请完全退出并重新打开山桥AI平台，再点击单点登录。'
