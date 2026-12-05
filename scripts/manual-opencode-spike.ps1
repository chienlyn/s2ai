# HUMAN-ONLY acceptance entry point. Amp must not execute this AI CLI runner.
#Requires -Version 7.0
param(
    [Parameter(Mandatory=$true)][string]$ProfileDirectory,
    [string]$PromptFile,
    [string]$SessionId
)
$ErrorActionPreference='Stop'
$root=(Resolve-Path $ProfileDirectory).Path
$manifest=Get-Content (Join-Path $root 'manifest.json') -Raw|ConvertFrom-Json
if($manifest.version -ne '2.0.32'){throw 'Recheck version-specific spike contract'}
$exe=$manifest.executable
if((Get-FileHash $exe -Algorithm SHA256).Hash.ToLowerInvariant() -cne $manifest.binaryHash){throw 'OpenCode binary changed; prepare a fresh profile'}
if(!$PromptFile){$PromptFile=Join-Path $manifest.cwd 'prompt.txt'}
$prompt=[IO.File]::ReadAllText((Resolve-Path $PromptFile).Path)
if([Text.Encoding]::UTF8.GetByteCount($prompt) -gt 512KB){throw 'Prompt exceeds spike limit'}
$receipt=Join-Path $root 'accepted-sessions.json'
$accepted=if(Test-Path $receipt){@(Get-Content $receipt -Raw|ConvertFrom-Json)}else{@()}
if($SessionId -and $SessionId -notin $accepted){throw 'Resume only a session previously accepted in this isolated profile'}
$privateKey=Read-Host 'Magpie API key (private; not saved)' -AsSecureString
$info=[Diagnostics.ProcessStartInfo]::new()
$info.FileName=$exe;$info.WorkingDirectory=$manifest.cwd
$info.UseShellExecute=$false;$info.CreateNoWindow=$true
$info.RedirectStandardInput=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
$info.StandardInputEncoding=[Text.UTF8Encoding]::new($false)
$info.StandardOutputEncoding=[Text.UTF8Encoding]::new($false)
$info.StandardErrorEncoding=[Text.UTF8Encoding]::new($false)
# No inherited provider keys, plugin variables, proxy config, server address or PWD.
$info.Environment.Clear()
foreach($key in @('SystemRoot','WINDIR','COMSPEC','PATHEXT','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS')){
    $value=[Environment]::GetEnvironmentVariable($key)
    if($value){$info.Environment[$key]=$value}
}
$info.Environment['PATH']=(Split-Path $exe -Parent)+';'+$env:SystemRoot+'\System32'
foreach($entry in $manifest.environment.PSObject.Properties){$info.Environment[$entry.Name]=[string]$entry.Value}
$info.Environment['MAGPIE_API_KEY']=[Net.NetworkCredential]::new('',$privateKey).Password
foreach($arg in $manifest.arguments){$info.ArgumentList.Add($arg)}
if($SessionId){$info.ArgumentList.Add('--session');$info.ArgumentList.Add($SessionId)}
$logdir=Join-Path $root ('capture-'+(Get-Date -Format yyyyMMdd-HHmmss-fff))
New-Item -ItemType Directory -Path $logdir|Out-Null
$process=[Diagnostics.Process]::new();$process.StartInfo=$info
$started=$false
try{
    Write-Warning 'This sends the prompt to Magpie. Isolation is not an OS sandbox. First-run SDK downloads may still occur. Ctrl+C interrupts this human acceptance run.'
    if(!$process.Start()){throw 'OpenCode did not start'}
    $started=$true
    $info.Environment.Remove('MAGPIE_API_KEY')|Out-Null
    $stdout=$process.StandardOutput.ReadToEndAsync();$stderr=$process.StandardError.ReadToEndAsync()
    if(!$process.StandardInput.WriteAsync($prompt).Wait(30000)){throw 'Timed out writing stdin'}
    $process.StandardInput.Close()
    $deadline=[DateTime]::UtcNow.AddSeconds(120)
    while(!$process.WaitForExit(100)){
        if([DateTime]::UtcNow -ge $deadline){throw '120-second manual spike timeout'}
    }
    if(!$stdout.Wait(5000) -or !$stderr.Wait(5000)){throw 'Capture pipes remain open; inspect descendant processes manually'}
    $encoding=[Text.UTF8Encoding]::new($false)
    $capture=Join-Path $logdir 'stdout.jsonl'
    [IO.File]::WriteAllText($capture,$stdout.GetAwaiter().GetResult(),$encoding)
    [IO.File]::WriteAllText((Join-Path $logdir 'stderr.txt'),$stderr.GetAwaiter().GetResult(),$encoding)
    [IO.File]::WriteAllText((Join-Path $logdir 'exit-code.txt'),[string]$process.ExitCode,$encoding)
    $node=(Get-Command node.exe -ErrorAction Stop).Source
    $checkArgs=@((Join-Path $PSScriptRoot 'opencode-spike.cjs'),'--inspect',$capture,[string]$process.ExitCode)
    if($SessionId){$checkArgs+=@($SessionId)}
    $result=& $node @checkArgs
    if($LASTEXITCODE -ne 0){throw "Capture rejected; inspect private files in $logdir"}
    $summary=$result|ConvertFrom-Json
    if($summary.truncated -or $summary.completedTools.Count){throw "Deny-all spike rejected truncated answer or executed tools; inspect $logdir"}
    @($accepted+$summary.sessionID|Select-Object -Unique)|ConvertTo-Json -AsArray|Set-Content $receipt -Encoding utf8
    $result
    Write-Output "Private capture: $logdir"
}finally{
    if($started -and !$process.HasExited){$process.Kill($true);$process.WaitForExit(5000)|Out-Null}
    $info.Environment.Remove('MAGPIE_API_KEY')|Out-Null
    $privateKey.Dispose();$process.Dispose()
}
