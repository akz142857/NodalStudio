# Nodal Studio PowerShell integration (OSC 7 directory + OSC 133 command marks).
if (-not (Get-Variable -Name __NodalPsIntegrationLoaded -Scope Global -ErrorAction SilentlyContinue)) {
    $Global:__NodalPsIntegrationLoaded = $true
    $Global:__NodalPsHasPrompted = $false
    $Global:__NodalOriginalPrompt = $function:prompt

    function Global:prompt {
        $lastSuccess = $?
        $lastCode = if ($lastSuccess) { 0 } elseif ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 1 }
        $esc = [char]27
        $bel = [char]7
        $cwd = (Get-Location).ProviderPath
        $uriPath = [System.Uri]::EscapeDataString($cwd.Replace('\', '/')).Replace('%2F', '/').Replace('%3A', ':').TrimStart('/')
        if ($Global:__NodalPsHasPrompted) {
            [Console]::Write("$esc]133;D;$lastCode$bel")
        }
        $Global:__NodalPsHasPrompted = $true
        [Console]::Write("$esc]7;file://localhost/$uriPath$bel")
        [Console]::Write("$esc]133;A$bel")
        if ($Global:__NodalOriginalPrompt) {
            & $Global:__NodalOriginalPrompt
        } else {
            "PS $cwd> "
        }
    }
}
