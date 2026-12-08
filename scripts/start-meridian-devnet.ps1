#Requires -Version 5.1
<#
.SYNOPSIS
    One-Command Live Solana Devnet Stack Launcher for Project MERIDIAN.

.DESCRIPTION
    Launches the complete Project MERIDIAN stack wired to live Solana Devnet
    (`deployments/devnet.json`) using `bun --smol`:
      1. indexer-api   (`:$ApiPort`, `SOLANA_RPC_URL`, `MERIDIAN_DEVNET=1`, optional `DEVNET_MINT_AUTHORITY_KEYPAIR`)
      2. keeper-mesh   (`KEEPER_MODE=rpc`, `SOLANA_RPC_URL`, Pyth Hermes + 0x02 Lazer crank + SPAN liquidator)
      3. mm-bot        (`MM_MODE=rpc`, `SOLANA_RPC_URL`, Avellaneda-Stoikov + RPI quoting)
      4. apps/terminal (`vite preview --port $UiPort --host 127.0.0.1`)

    Guarantees clean teardown of ALL spawned child PIDs in `finally` on `Ctrl+C` or `-SmokeTest`.

.EXAMPLE
    .\scripts\start-meridian-devnet.ps1
    .\scripts\start-meridian-devnet.ps1 -MintAuthorityKeypair $HOME\.config\solana\id.json
    .\scripts\start-meridian-devnet.ps1 -SmokeTest
#>

[CmdletBinding()]
param(
    [int]$ApiPort = 4000,
    [int]$UiPort = 3000,
    [string]$RpcUrl = 'https://api.devnet.solana.com',
    [string]$MintAuthorityKeypair = '',
    [ValidateSet('auto', 'hermes', 'gbm')]
    [string]$OracleMode = 'auto',
    [int]$TickMs = 1500,
    [switch]$Rebuild,
    [switch]$SmokeTest
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot          = Split-Path -Parent $PSScriptRoot
$DevnetJsonPath    = Join-Path $RepoRoot 'deployments\devnet.json'
$TerminalDir       = Join-Path $RepoRoot 'apps\terminal'
$TerminalDistIndex = Join-Path $TerminalDir 'dist\index.html'
$ViteJsPath        = Join-Path $TerminalDir 'node_modules\vite\bin\vite.js'

$ApiBaseUrl = "http://127.0.0.1:$ApiPort"
$UiBaseUrl  = "http://127.0.0.1:$UiPort"
$WsBaseUrl  = "ws://127.0.0.1:$ApiPort/ws"

$SpawnedDaemons = New-Object System.Collections.Generic.List[object]
$TempLogFiles   = New-Object System.Collections.Generic.List[string]
$CancelFlag     = $false
$CancelHandler  = $null

function Resolve-MintAuthorityKeypairPath {
    if ($MintAuthorityKeypair -and $MintAuthorityKeypair.Trim().Length -gt 0) {
        if (Test-Path -LiteralPath $MintAuthorityKeypair) {
            return (Resolve-Path -LiteralPath $MintAuthorityKeypair).Path
        }
        Write-Warning "[devnet] Specified -MintAuthorityKeypair not found at: $MintAuthorityKeypair"
    }

    $candidates = @(
        $env:DEVNET_MINT_AUTHORITY_KEYPAIR,
        $env:SOLANA_KEYPAIR_PATH,
        (Join-Path $env:USERPROFILE '.config\solana\id.json'),
        '$HOME\.config\solana\id.json'
    )
    foreach ($cand in $candidates) {
        if ($cand -and $cand.Trim().Length -gt 0 -and (Test-Path -LiteralPath $cand)) {
            return $cand
        }
    }
    return ''
}

function Ensure-TerminalBuilt {
    if ($Rebuild -or -not (Test-Path -LiteralPath $TerminalDistIndex)) {
        Write-Host '[devnet] Building apps/terminal production bundle (vite build)...' -ForegroundColor Cyan
        $prevGw = $env:VITE_MERIDIAN_GATEWAY_URL
        if ($ApiPort -ne 4000) {
            $env:VITE_MERIDIAN_GATEWAY_URL = $ApiBaseUrl
        }
        try {
            & bun run --cwd $TerminalDir build
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to build apps/terminal (exit $LASTEXITCODE)"
            }
        } finally {
            if ($null -eq $prevGw) {
                Remove-Item Env:VITE_MERIDIAN_GATEWAY_URL -ErrorAction SilentlyContinue
            } else {
                $env:VITE_MERIDIAN_GATEWAY_URL = $prevGw
            }
        }
    }

    if (-not (Test-Path -LiteralPath $ViteJsPath)) {
        throw "Vite CLI missing at $ViteJsPath. Run 'bun install' first."
    }
}

function Start-ManagedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [hashtable]$EnvOverrides = @{}
    )

    $runTag = "$PID-devnet-$ApiPort-$UiPort-$Name"
    $stdoutLog = Join-Path ([System.IO.Path]::GetTempPath()) "meridian-$runTag.out.log"
    $stderrLog = Join-Path ([System.IO.Path]::GetTempPath()) "meridian-$runTag.err.log"
    $TempLogFiles.Add($stdoutLog)
    $TempLogFiles.Add($stderrLog)

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $escaped = foreach ($a in $Arguments) {
        if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
    }
    $psi.Arguments = ($escaped -join ' ')
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    foreach ($k in $EnvOverrides.Keys) {
        $psi.EnvironmentVariables[$k] = [string]$EnvOverrides[$k]
    }

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()

    try {
        if (-not $proc.HasExited) {
            $proc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal
        }
    } catch {
        # Ignore if constrained by job object
    }

    $outFs = [System.IO.File]::Open($stdoutLog, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    $errFs = [System.IO.File]::Open($stderrLog, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    $outTask = $proc.StandardOutput.BaseStream.CopyToAsync($outFs)
    $errTask = $proc.StandardError.BaseStream.CopyToAsync($errFs)

    $entry = [PSCustomObject]@{
        Name      = $Name
        Process   = $proc
        Pid       = $proc.Id
        OutLog    = $stdoutLog
        ErrLog    = $stderrLog
        OutStream = $outFs
        ErrStream = $errFs
        OutTask   = $outTask
        ErrTask   = $errTask
    }
    $SpawnedDaemons.Add($entry)
    return $entry
}

function Wait-ForHttpReady {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][int]$TimeoutSec,
        [Parameter(Mandatory = $true)][scriptblock]$Probe
    )

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $lastErr = $null
    while ((Get-Date) -lt $deadline) {
        try {
            $res = & $Probe
            if ($res) { return $res }
        } catch {
            $lastErr = $_.Exception.Message
        }
        Start-Sleep -Milliseconds 200
    }
    throw "Timed out after ${TimeoutSec}s waiting for $Label (last error: $lastErr)"
}

function Get-DaemonRssSummary {
    $rows = @()
    $totalMb = 0.0
    foreach ($d in $SpawnedDaemons) {
        $rssMb = 0.0
        $p = Get-Process -Id $d.Pid -ErrorAction SilentlyContinue
        if ($p) {
            $rssMb = [Math]::Round($p.WorkingSet64 / 1MB, 2)
            $totalMb += $rssMb
        }
        $rows += [PSCustomObject]@{
            Name  = $d.Name
            Pid   = $d.Pid
            RssMb = $rssMb
        }
    }
    return [PSCustomObject]@{
        Rows    = $rows
        TotalMb = [Math]::Round($totalMb, 2)
    }
}

function Stop-AllManagedDaemons {
    if ($SpawnedDaemons.Count -eq 0) {
        return
    }

    for ($i = $SpawnedDaemons.Count - 1; $i -ge 0; $i--) {
        $d = $SpawnedDaemons[$i]
        try {
            if (-not $d.Process.HasExited) {
                $d.Process.Kill()
            }
        } catch { }
        try {
            Stop-Process -Id $d.Pid -Force -ErrorAction SilentlyContinue
        } catch { }
        try {
            & taskkill /PID $d.Pid /T /F 2>$null | Out-Null
        } catch { }
    }

    $survivors = @()
    foreach ($d in $SpawnedDaemons) {
        for ($wait = 0; $wait -lt 12; $wait++) {
            if (-not (Get-Process -Id $d.Pid -ErrorAction SilentlyContinue)) { break }
            try { Stop-Process -Id $d.Pid -Force -ErrorAction SilentlyContinue } catch { }
            try { & taskkill /PID $d.Pid /T /F 2>$null | Out-Null } catch { }
            Start-Sleep -Milliseconds 200
        }
        if (Get-Process -Id $d.Pid -ErrorAction SilentlyContinue) {
            $survivors += "$($d.Name):$($d.Pid)"
        }
        try { $d.OutStream.Dispose() } catch { }
        try { $d.ErrStream.Dispose() } catch { }
        try { $d.Process.Dispose() } catch { }
    }

    if ($SmokeTest) {
        foreach ($logPath in $TempLogFiles) {
            if (Test-Path -LiteralPath $logPath) {
                Remove-Item -LiteralPath $logPath -Force -ErrorAction SilentlyContinue
            }
        }
    }

    if ($survivors.Count -gt 0) {
        throw "Orphan child processes survived teardown: $($survivors -join ', ')"
    }

    $pidSummary = ($SpawnedDaemons | ForEach-Object { "$($_.Name):$($_.Pid)" }) -join ', '
    Write-Host "[CLEANUP] Terminated all $($SpawnedDaemons.Count) child processes cleanly ($pidSummary) — 0 orphan processes." -ForegroundColor Green
}

try {
    $bunCmd = (Get-Command 'bun' -ErrorAction Stop).Source
    Ensure-TerminalBuilt

    $manifest = $null
    if (Test-Path -LiteralPath $DevnetJsonPath) {
        $manifest = Get-Content -LiteralPath $DevnetJsonPath -Raw | ConvertFrom-Json
        if ($manifest.rpcUrl -and -not $PSBoundParameters.ContainsKey('RpcUrl')) {
            $RpcUrl = [string]$manifest.rpcUrl
        }
    } else {
        Write-Warning "[devnet] $DevnetJsonPath not found yet. Run 'bun run scripts/bootstrap-devnet.ts --keypair <path>' first."
    }

    $resolvedKeypair = Resolve-MintAuthorityKeypairPath

    # 1. Start indexer-api in Solana Devnet mode (`:$ApiPort`)
    $indexerEnv = @{
        PORT            = [string]$ApiPort
        SOLANA_RPC_URL  = $RpcUrl
        MERIDIAN_DEVNET = '1'
    }
    if ($resolvedKeypair) {
        $indexerEnv['DEVNET_MINT_AUTHORITY_KEYPAIR'] = $resolvedKeypair
    }
    $null = Start-ManagedProcess -Name 'indexer-api' `
        -WorkingDirectory (Join-Path $RepoRoot 'services\indexer-api') `
        -FilePath $bunCmd `
        -Arguments @('--smol', 'src/index.ts') `
        -EnvOverrides $indexerEnv

    $healthInit = Wait-ForHttpReady -Label "indexer-api ($ApiBaseUrl/api/health)" -TimeoutSec 25 -Probe {
        $resp = Invoke-RestMethod -Uri "$ApiBaseUrl/api/health" -Method Get -TimeoutSec 3
        if ($resp.ok) { return $resp }
        return $null
    }

    # 2. Start keeper-mesh in Devnet RPC mode (`KEEPER_MODE=rpc`)
    $keeperEnv = @{
        KEEPER_MODE                = 'rpc'
        SOLANA_RPC_URL             = $RpcUrl
        GATEWAY_URL                = $ApiBaseUrl
        KEEPER_ORACLE_MODE         = $OracleMode
        KEEPER_TICK_MS             = [string]$TickMs
        MERIDIAN_DEVNET            = '1'
        MERIDIAN_SIMPLEX_GRACE_SEC = '120'
    }
    if ($resolvedKeypair) {
        $keeperEnv['SOLANA_KEYPAIR_PATH'] = $resolvedKeypair
        $keeperEnv['DEVNET_MINT_AUTHORITY_KEYPAIR'] = $resolvedKeypair
    }
    $null = Start-ManagedProcess -Name 'keeper-mesh' `
        -WorkingDirectory (Join-Path $RepoRoot 'services\keeper-mesh') `
        -FilePath $bunCmd `
        -Arguments @('--smol', 'src/index.ts') `
        -EnvOverrides $keeperEnv

    # 3. Start mm-bot in Devnet RPC mode (`MM_MODE=rpc`)
    $mmEnv = @{
        MM_MODE         = 'rpc'
        SOLANA_RPC_URL  = $RpcUrl
        GATEWAY_URL     = $ApiBaseUrl
        MM_TICK_MS      = [string]$TickMs
        MM_ENABLE_RPI   = '1'
        MERIDIAN_DEVNET = '1'
    }
    if ($resolvedKeypair) {
        $mmEnv['SOLANA_KEYPAIR_PATH'] = $resolvedKeypair
    }
    $null = Start-ManagedProcess -Name 'mm-bot' `
        -WorkingDirectory (Join-Path $RepoRoot 'services\mm-bot') `
        -FilePath $bunCmd `
        -Arguments @('--smol', 'src/index.ts', '--rpc', '--rpc-url', $RpcUrl, '--gateway', $ApiBaseUrl, '--tick-ms', [string]$TickMs, '--no-cancel-on-exit', '--rpi') `
        -EnvOverrides $mmEnv

    # 4. Start apps/terminal (`vite preview` on `:$UiPort`)
    $null = Start-ManagedProcess -Name 'terminal-ui' `
        -WorkingDirectory $TerminalDir `
        -FilePath $bunCmd `
        -Arguments @('--smol', $ViteJsPath, 'preview', '--port', [string]$UiPort, '--host', '127.0.0.1', '--strictPort')

    $uiCheck = Wait-ForHttpReady -Label "apps/terminal ($UiBaseUrl)" -TimeoutSec 30 -Probe {
        $r = Invoke-WebRequest -Uri $UiBaseUrl -UseBasicParsing -TimeoutSec 3
        if ($r.StatusCode -eq 200 -and ($r.Content -match 'MERIDIAN|root')) {
            return $r
        }
        return $null
    }

    $rss = Get-DaemonRssSummary
    $rssLine = ($rss.Rows | ForEach-Object { "$($_.Name)=$($_.RssMb)MB(pid:$($_.Pid))" }) -join ' | '
    $progId = if ($manifest -and $manifest.programId) { [string]$manifest.programId } else { '6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG' }
    $altId  = if ($manifest -and $manifest.lookupTableAddress) { [string]$manifest.lookupTableAddress } else { '(pending bootstrap)' }
    $mktCnt = if ($manifest -and $manifest.markets) { $manifest.markets.Count } else { 0 }

    Write-Host ''
    Write-Host '================================================================================' -ForegroundColor DarkCyan
    Write-Host '  PROJECT MERIDIAN — LIVE SOLANA DEVNET STACK' -ForegroundColor Cyan
    Write-Host '================================================================================' -ForegroundColor DarkCyan
    Write-Host ("  Trading Terminal UI : {0}  [HTTP {1} OK]" -f $UiBaseUrl, $uiCheck.StatusCode) -ForegroundColor Green
    Write-Host ("  Indexer Gateway API : {0}/api/health  [200 OK | slot={1}]" -f $ApiBaseUrl, $healthInit.slot) -ForegroundColor Green
    Write-Host ("  WebSocket Stream    : {0}" -f $WsBaseUrl) -ForegroundColor Green
    Write-Host ("  Solana Devnet RPC   : {0}" -f $RpcUrl) -ForegroundColor Yellow
    Write-Host ("  Program ID          : {0}  (https://solscan.io/account/{0}?cluster=devnet)" -f $progId) -ForegroundColor Gray
    Write-Host ("  Canonical ALT       : {0}" -f $altId) -ForegroundColor Gray
    Write-Host ("  Manifest Markets    : {0} configured in deployments/devnet.json" -f $mktCnt) -ForegroundColor Gray
    Write-Host ("  Mint Authority Key  : {0}" -f $(if ($resolvedKeypair) { "LOADED ($resolvedKeypair)" } else { 'UNSET (faucet minting disabled; pass -MintAuthorityKeypair)' })) -ForegroundColor Gray
    Write-Host ("  Daemon Modes        : MERIDIAN_DEVNET=1 | KEEPER_MODE=rpc | MM_MODE=rpc (tick={0}ms)" -f $TickMs) -ForegroundColor Gray
    Write-Host ("  Combined RAM (RSS)  : {0} MB  [{1}]" -f $rss.TotalMb, $rssLine) -ForegroundColor Yellow
    Write-Host '================================================================================' -ForegroundColor DarkCyan

    if ($SmokeTest) {
        Write-Host "[SMOKE-TEST PASS] Devnet stack booted cleanly on :$ApiPort and :$UiPort (Combined RSS=$($rss.TotalMb)MB)." -ForegroundColor Green
    } else {
        Write-Host '  Press Ctrl+C to stop all Devnet services and clean up child PIDs...' -ForegroundColor White
        $CancelHandler = [ConsoleCancelEventHandler]{
            param($sender, $e)
            $e.Cancel = $true
            Set-Variable -Name CancelFlag -Scope Script -Value $true
        }
        [Console]::add_CancelKeyPress($CancelHandler)
        while (-not $CancelFlag) {
            foreach ($d in $SpawnedDaemons) {
                if ($d.Process.HasExited) {
                    throw "Daemon $($d.Name) (pid=$($d.Pid)) exited unexpectedly with code $($d.Process.ExitCode). Check $($d.ErrLog)"
                }
            }
            Start-Sleep -Milliseconds 350
        }
    }
} finally {
    if ($null -ne $CancelHandler) {
        try { [Console]::remove_CancelKeyPress($CancelHandler) } catch { }
    }
    Stop-AllManagedDaemons
}
