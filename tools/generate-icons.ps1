# Regenerates the RepoZip icons (Windows, uses System.Drawing).
# The 128px icon follows the Chrome Web Store guideline: 96x96 artwork with 16px transparent padding.
# Toolbar sizes use almost the whole canvas so they stay legible.
param([string]$OutDir = (Join-Path $PSScriptRoot '..\icons'))

Add-Type -AssemblyName System.Drawing

# Artwork is designed on a 120x120 grid and placed inside the padding for each size.
$Padding = @{ 16 = 0.5; 32 = 1; 48 = 2; 128 = 16 }

function New-Icon([int]$Size, [string]$Path) {
    $inset = $Padding[$Size]
    $k = ($Size - 2 * $inset) / 120.0
    function P([double]$x, [double]$y) { New-Object System.Drawing.PointF ([single]($inset + $x * $k)), ([single]($inset + $y * $k)) }

    $bitmap = New-Object System.Drawing.Bitmap $Size, $Size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)

        # Rounded green tile.
        $rect = New-Object System.Drawing.RectangleF ([single]$inset), ([single]$inset), ([single](120 * $k)), ([single](120 * $k))
        $d = [single](52 * $k)
        $tile = New-Object System.Drawing.Drawing2D.GraphicsPath
        $tile.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
        $tile.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
        $tile.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
        $tile.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
        $tile.CloseFigure()
        $top = [System.Drawing.Color]::FromArgb(255, 46, 160, 67)
        $bottom = [System.Drawing.Color]::FromArgb(255, 26, 127, 55)
        $fill = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $top, $bottom, 90
        $g.FillPath($fill, $tile)

        # Download arrow.
        $arrow = [System.Drawing.PointF[]]@((P 48 18), (P 72 18), (P 72 54), (P 91 54), (P 60 86), (P 29 54), (P 48 54))
        $g.FillPolygon([System.Drawing.Brushes]::White, $arrow)

        # Tray.
        $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), ([single][Math]::Max(1.5, 11 * $k))
        $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
        $g.DrawLines($pen, [System.Drawing.PointF[]]@((P 23 78), (P 23 100), (P 97 100), (P 97 78)))

        $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    finally {
        $g.Dispose()
        $bitmap.Dispose()
    }
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
foreach ($size in 16, 32, 48, 128) {
    New-Icon -Size $size -Path (Join-Path $OutDir "icon$size.png")
}
Write-Host "Icons written to $((Resolve-Path $OutDir).Path)"
