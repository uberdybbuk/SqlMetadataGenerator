$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json

$t = [Type]::GetTypeFromProgID('Outlook.Application')
if (-not $t) { Write-Error 'NO_OUTLOOK_COM'; exit 1 }
$ol = [Activator]::CreateInstance($t)
$ns = $ol.GetNamespace('MAPI')
$inbox = $null
$items = $null
try {
    $inbox = $ns.GetDefaultFolder(6) # olFolderInbox
    $items = $inbox.Items
    try { $items.Sort('[ReceivedTime]', $true) } catch {}

    $target = [string]$req.target
    $limit = [int]$req.limit
    $total = [int]$items.Count
    $PR_SMTP_W = 'http://schemas.microsoft.com/mapi/proptag/0x39FE001F'
    $PR_SMTP_A = 'http://schemas.microsoft.com/mapi/proptag/0x39FE001E'
    $PR_SENDER_SMTP_W = 'http://schemas.microsoft.com/mapi/proptag/0x5D01001F'

    $scanned = 0
    $found = New-Object System.Collections.ArrayList

    for ($i = 1; $i -le $total -and $scanned -lt $limit; $i++) {
        $item = $null
        $recs = $null
        $itemPa = $null
        try {
            try { $item = $items.Item($i) } catch { continue }
            if (-not $item) { continue }

            $cls = 0
            try { $cls = [int]$item.Class } catch {}
            if ($cls -ne 43) { continue } # olMail only

            $scanned++
            $toText = ''
            $ccText = ''
            try { if ($item.To) { $toText = [string]$item.To } } catch {}
            try { if ($item.CC) { $ccText = [string]$item.CC } } catch {}

            $inTo = ($toText.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0)
            $inCc = ($ccText.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0)

            $toList = New-Object System.Collections.ArrayList
            $ccList = New-Object System.Collections.ArrayList

            try {
                $recs = $item.Recipients
                $recCount = [int]$recs.Count
                for ($r = 1; $r -le $recCount; $r++) {
                    $rec = $null
                    $pa = $null
                    try {
                        $rec = $recs.Item($r)
                        $rtype = 0
                        try { $rtype = [int]$rec.Type } catch {}
                        if ($rtype -ne 1 -and $rtype -ne 2) { continue } # 1=To, 2=CC

                        $rName = ''
                        $rAddr = ''
                        $rSmtp = ''
                        try { if ($rec.Name) { $rName = [string]$rec.Name } } catch {}
                        try { if ($rec.Address) { $rAddr = [string]$rec.Address } } catch {}
                        try {
                            $pa = $rec.PropertyAccessor
                            try { $rSmtp = [string]$pa.GetProperty($PR_SMTP_W) } catch {}
                            if (-not $rSmtp) {
                                try { $rSmtp = [string]$pa.GetProperty($PR_SMTP_A) } catch {}
                            }
                        } catch {}

                        $hit = (
                            ($rName.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
                            ($rAddr.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
                            ($rSmtp.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0)
                        )
                        $display = if ($rSmtp) { $rSmtp } elseif ($rAddr) { $rAddr } else { $rName }

                        if ($rtype -eq 1) {
                            if ($display) { [void]$toList.Add($display) }
                            if ($hit) { $inTo = $true }
                        } elseif ($rtype -eq 2) {
                            if ($display) { [void]$ccList.Add($display) }
                            if ($hit) { $inCc = $true }
                        }
                    } finally {
                        if ($pa) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($pa) }
                        if ($rec) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($rec) }
                    }
                }
            } catch {}

            if ($inTo -or $inCc) {
                $received = ''
                $subject = ''
                $senderName = ''
                $senderAddr = ''
                $entryId = ''

                try { $received = $item.ReceivedTime.ToString('yyyy-MM-dd HH:mm:ss') } catch {}
                try { if ($item.Subject) { $subject = [string]$item.Subject } } catch {}
                try { if ($item.SenderName) { $senderName = [string]$item.SenderName } } catch {}
                try { if ($item.SenderEmailAddress) { $senderAddr = [string]$item.SenderEmailAddress } } catch {}
                if (-not $senderAddr.Contains('@')) {
                    try {
                        $itemPa = $item.PropertyAccessor
                        $smtp = [string]$itemPa.GetProperty($PR_SENDER_SMTP_W)
                        if ($smtp) { $senderAddr = $smtp }
                    } catch {}
                }
                try { if ($item.EntryID) { $entryId = [string]$item.EntryID } } catch {}

                $sender = if ($senderName -and $senderAddr -and $senderAddr.Contains('@') -and $senderName -ne $senderAddr) {
                    "$senderName <$senderAddr>"
                } elseif ($senderAddr -and $senderAddr.Contains('@')) {
                    $senderAddr
                } elseif ($senderName) {
                    $senderName
                } else {
                    $senderAddr
                }

                $matchedIn = @()
                if ($inTo) { $matchedIn += 'To' }
                if ($inCc) { $matchedIn += 'CC' }

                [void]$found.Add(@{
                    entryId = $entryId
                    received = $received
                    sender = $sender
                    subject = $subject
                    matchedIn = ($matchedIn -join ', ')
                    to = if ($toList.Count -gt 0) { ($toList -join '; ') } else { $toText }
                    cc = if ($ccList.Count -gt 0) { ($ccList -join '; ') } else { $ccText }
                })
            }
        } finally {
            if ($itemPa) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($itemPa) }
            if ($recs) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($recs) }
            if ($item) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($item) }
        }
    }

    @{
        folder = [string]$inbox.FolderPath
        totalInFolder = $total
        scanned = $scanned
        matches = @($found)
    } | ConvertTo-Json -Depth 4 -Compress
} finally {
    if ($items) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($items) }
    if ($inbox) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($inbox) }
    if ($ns) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($ns) }
    if ($ol) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($ol) }
    [GC]::Collect()
    [GC]::WaitForPendingFinalizers()
}
