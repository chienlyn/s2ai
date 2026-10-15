$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

function Get-Context($request) {
    $expected = ($request.selectedText -replace '\s+', ' ').Trim()
    if (-not $expected) { return $null }
    $program = [IO.Path]::GetFileNameWithoutExtension($request.programName)
    if ($program -eq 'WINWORD') {
        try {
            $word = [Runtime.InteropServices.Marshal]::GetActiveObject('Word.Application')
            $range = $word.Selection.Range.Duplicate
            $current = ($range.Text -replace '\s+', ' ').Trim()
            $paragraphs = $range.Paragraphs
            $text = $range.Document.Range($paragraphs.First.Range.Start, $paragraphs.Last.Range.End).Text.Trim()
            # A toolbar click can collapse the caret, but it must remain in the matching paragraph.
            if (($current -eq $expected -or $range.Start -eq $range.End) -and
                ($text -replace '\s+', ' ').Contains($expected) -and $text.Length -le 20000) {
                return @{selectedText=$request.selectedText; contextText=$text; source='word-paragraph'}
            }
        } catch { }
    }
    $point = New-Object System.Windows.Point($request.x, $request.y)
    $element = [System.Windows.Automation.AutomationElement]::FromPoint($point)
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    for ($depth = 0; $element -and $depth -lt 12; $depth++) {
        if ((Get-Process -Id $element.Current.ProcessId).ProcessName -ne $program) { break }
        $pattern = $null
        if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
            foreach ($selection in $pattern.GetSelection()) {
                $selected = $selection.GetText(20000)
                if (($selected -replace '\s+', ' ').Trim() -ne $expected) { continue }
                $paragraph = $selection.Clone()
                $paragraph.ExpandToEnclosingUnit([System.Windows.Automation.Text.TextUnit]::Paragraph)
                $parts = @($paragraph.GetText(12000))
                foreach ($direction in @(-1, 1)) {
                    $neighbor = $paragraph.Clone()
                    if ($neighbor.Move([System.Windows.Automation.Text.TextUnit]::Paragraph, $direction) -ne 0) {
                        if ($direction -lt 0) { $parts = @($neighbor.GetText(4000)) + $parts }
                        else { $parts += $neighbor.GetText(4000) }
                    }
                }
                $text = (($parts | Where-Object { $_ } | Select-Object -Unique) -join "`n`n").Trim()
                if (($text -replace '\s+', ' ').Contains($expected)) {
                    return @{selectedText=$selected; contextText=$text; source='uia-textpattern'}
                }
            }
        }
        $element = $walker.GetParent($element)
    }
    return $null
}

try {
    $request = [Console]::In.ReadLine() | ConvertFrom-Json
    $result = Get-Context $request
    ConvertTo-Json -InputObject $result -Compress
} catch { [Console]::WriteLine('null') }
