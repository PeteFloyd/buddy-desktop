$ErrorActionPreference = 'Stop'
$dir = Join-Path ([Environment]::GetFolderPath('ApplicationData')) '山桥AI平台'
New-Item -ItemType Directory -Path $dir -Force | Out-Null
$dest = Join-Path $dir 'sso-client.env'
if (Test-Path -LiteralPath $dest) { Copy-Item -LiteralPath $dest -Destination ($dest + '.before-' + (Get-Date -Format 'yyyyMMddHHmmss')) }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'sso-client.env') -Destination $dest -Force
$acl = Get-Acl -LiteralPath $dest; $acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'Allow')); Set-Acl -LiteralPath $dest -AclObject $acl
Write-Host '内测认证配置已导入。请完全退出并重新打开山桥AI平台，再点击单点登录。'
