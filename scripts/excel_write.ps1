$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json

$t = [Type]::GetTypeFromProgID('Excel.Application')
if (-not $t) { Write-Error 'NO_EXCEL_COM'; exit 1 }

$spec = Get-Content -LiteralPath ([string]$req.specPath) -Raw -Encoding UTF8 | ConvertFrom-Json
$outPath = [string]$req.outPath
$browseUrl = [string]$spec.browseUrl

if (Test-Path -LiteralPath $outPath) {
    Remove-Item -LiteralPath $outPath -Force
}

$excel = $null
$wb = $null
$sheets = $null
try {
    $excel = [Activator]::CreateInstance($t)
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.ScreenUpdating = $false

    $wb = $excel.Workbooks.Add()
    $sheets = $wb.Worksheets
    $sheetSpecs = @($spec.sheets)

    while ($sheets.Count -lt $sheetSpecs.Count) {
        $null = $sheets.Add([Type]::Missing, $sheets.Item($sheets.Count))
    }
    while ($sheets.Count -gt $sheetSpecs.Count -and $sheets.Count -gt 1) {
        $extra = $sheets.Item($sheets.Count)
        try { $extra.Delete() } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($extra) }
    }

    $inv = [Globalization.CultureInfo]::InvariantCulture

    for ($s = 0; $s -lt $sheetSpecs.Count; $s++) {
        $ss = $sheetSpecs[$s]
        $ws = $sheets.Item($s + 1)
        try {
            $ws.Name = [string]$ss.name
            $cols = @($ss.columns)
            $rows = @($ss.rows)
            $colCount = $cols.Count
            $rowCount = $rows.Count + 1
            if ($colCount -eq 0) { continue }

            $grid = New-Object 'object[,]' $rowCount, $colCount
            for ($c = 0; $c -lt $colCount; $c++) {
                $grid[0, $c] = [string]$cols[$c].header
            }

            for ($r = 0; $r -lt $rows.Count; $r++) {
                $rowArr = @($rows[$r])
                for ($c = 0; $c -lt $colCount; $c++) {
                    $val = if ($c -lt $rowArr.Count) { $rowArr[$c] } else { $null }
                    if ($null -eq $val -or $val -eq '') { continue }
                    $kind = [string]$cols[$c].kind
                    if ($kind -eq 'number') {
                        try { $grid[($r + 1), $c] = [double]$val } catch { $grid[($r + 1), $c] = [string]$val }
                    } elseif ($kind -eq 'date') {
                        try {
                            $dt = [datetime]::ParseExact([string]$val, 'yyyy-MM-dd', $inv)
                            $grid[($r + 1), $c] = $dt.ToOADate()
                        } catch {
                            $grid[($r + 1), $c] = [string]$val
                        }
                    } elseif ($kind -eq 'datetime') {
                        $parsed = $false
                        foreach ($fmt in @('yyyy-MM-dd HH:mm', 'yyyy-MM-dd HH:mm:ss', 'yyyy-MM-dd')) {
                            try {
                                $dt = [datetime]::ParseExact([string]$val, $fmt, $inv)
                                $grid[($r + 1), $c] = $dt.ToOADate()
                                $parsed = $true
                                break
                            } catch {}
                        }
                        if (-not $parsed) { $grid[($r + 1), $c] = [string]$val }
                    } else {
                        $grid[($r + 1), $c] = [string]$val
                    }
                }
            }

            # Apply column formats before writing data so text columns stay text.
            for ($c = 0; $c -lt $colCount; $c++) {
                $kind = [string]$cols[$c].kind
                $colRange = $ws.Columns.Item($c + 1)
                try {
                    if ($kind -eq 'date') {
                        $colRange.NumberFormat = 'yyyy-mm-dd'
                    } elseif ($kind -eq 'datetime') {
                        $colRange.NumberFormat = 'yyyy-mm-dd hh:mm'
                    } elseif ($kind -eq 'text' -or $kind -eq 'key') {
                        $colRange.NumberFormat = '@'
                    }
                } finally {
                    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($colRange)
                }
            }

            $topLeft = $ws.Cells.Item(1, 1)
            $bottomRight = $ws.Cells.Item($rowCount, $colCount)
            $dataRange = $ws.Range($topLeft, $bottomRight)
            try {
                $dataRange.Value2 = $grid
            } finally {
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($dataRange)
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($bottomRight)
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($topLeft)
            }

            # Header style: bold + light gray fill.
            $hStart = $ws.Cells.Item(1, 1)
            $hEnd = $ws.Cells.Item(1, $colCount)
            $headerRange = $ws.Range($hStart, $hEnd)
            try {
                $headerRange.Font.Bold = $true
                $headerRange.Interior.Color = 0xD9D9D9
            } finally {
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($headerRange)
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($hEnd)
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($hStart)
            }

            # Add Jira browse hyperlinks for key columns.
            if ($browseUrl) {
                for ($c = 0; $c -lt $colCount; $c++) {
                    if ([string]$cols[$c].kind -ne 'key') { continue }
                    for ($r = 0; $r -lt $rows.Count; $r++) {
                        $rowArr = @($rows[$r])
                        $k = if ($c -lt $rowArr.Count -and $null -ne $rowArr[$c]) { [string]$rowArr[$c] } else { '' }
                        if (-not $k) { continue }
                        $cell = $ws.Cells.Item($r + 2, $c + 1)
                        try {
                            [void]$ws.Hyperlinks.Add($cell, ($browseUrl + $k), '', '', $k)
                        } catch {} finally {
                            [void][Runtime.InteropServices.Marshal]::ReleaseComObject($cell)
                        }
                    }
                }
            }

            $used = $ws.UsedRange
            try {
                [void]$used.Columns.AutoFit()
                for ($c = 1; $c -le $colCount; $c++) {
                    $colObj = $ws.Columns.Item($c)
                    try {
                        if ([double]$colObj.ColumnWidth -gt 60) {
                            $colObj.ColumnWidth = 60
                            $colObj.WrapText = $true
                        }
                    } finally {
                        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($colObj)
                    }
                }
                if ($ss.autoFilter -and $rowCount -gt 1) {
                    try { [void]$used.AutoFilter() } catch {}
                }
                $used.VerticalAlignment = -4160 # xlTop
            } finally {
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($used)
            }

            if ($ss.freezeHeader) {
                try {
                    $ws.Activate()
                    $excel.ActiveWindow.SplitRow = 1
                    $excel.ActiveWindow.FreezePanes = $true
                } catch {}
            }
        } finally {
            [void][Runtime.InteropServices.Marshal]::ReleaseComObject($ws)
        }
    }

    if ($sheets.Count -gt 0) {
        $first = $sheets.Item(1)
        try { $first.Activate() } catch {} finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($first) }
    }

    $wb.SaveAs($outPath, 51) # xlOpenXMLWorkbook (.xlsx)
    @{ ok = $true; path = $outPath; bytes = (Get-Item -LiteralPath $outPath).Length } | ConvertTo-Json -Compress
} finally {
    if ($sheets) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($sheets) }
    if ($wb) {
        try { $wb.Close($false) } catch {}
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($wb)
    }
    if ($excel) {
        try { $excel.Quit() } catch {}
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($excel)
    }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
