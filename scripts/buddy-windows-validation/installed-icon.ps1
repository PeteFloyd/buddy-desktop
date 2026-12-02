# Observe the actual icon embedded in the installed executable, rather than a source resource.
param([Parameter(Mandatory)][string] $Executable, [Parameter(Mandatory)][string] $Output)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$icon = [Drawing.Icon]::ExtractAssociatedIcon($Executable)
if ($null -eq $icon) { throw 'The installed executable has no extractable application icon.' }
$bitmap = $icon.ToBitmap()
try {
    $red = 0; $opaque = 0
    for ($y = 0; $y -lt $bitmap.Height; $y++) {
        for ($x = 0; $x -lt $bitmap.Width; $x++) {
            $pixel = $bitmap.GetPixel($x, $y)
            if ($pixel.A -gt 128) {
                $opaque++
                if ($pixel.R -gt 150 -and $pixel.G -lt 110 -and $pixel.B -lt 110) { $red++ }
            }
        }
    }
    $bitmap.Save($Output + '.png', [Drawing.Imaging.ImageFormat]::Png)
    if ($opaque -eq 0 -or $red / $opaque -lt 0.1) { throw 'The installed executable does not show the approved red application icon.' }
    @{ actual_installed_executable = $true; width = $bitmap.Width; height = $bitmap.Height; red_icon_visible = $true } | ConvertTo-Json | Set-Content ($Output + '.json') -Encoding utf8
} finally { $bitmap.Dispose(); $icon.Dispose() }
