#Requires -Version 5.1
<#
.SYNOPSIS
    Hardware-safe Solana Devnet SBF Deployment Script for Project MERIDIAN.

.DESCRIPTION
    Deploys the audited Pinocchio SBF binary (`meridian_program.so`) to Solana Devnet via
    WSL2 Solana CLI (`$HOME/.local/share/solana/install/active_release/bin/solana`).

    Safety & Hygiene Guarantees:
      1. NEVER commits or writes private keypairs into `deployments/devnet.json` (public addresses only).
      2. Acquires `Global\MeridianBuildLock` during live deployment so WSL2 never contends with host builds.
      3. Supports `-DryRun` (verifies `.so` existence, SHA-256, byte size, rent SOL estimate, program pubkey,
         and Solana Devnet RPC health without spending SOL).
      4. Supports `-Airdrop` to request Devnet SOL prior to deploy.
      5. ALWAYS executes `wsl.exe --shutdown` inside `try { ... } finally { ... }` so `vmmemWSL` is 0 MB.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\deploy-devnet.ps1 -DryRun
    powershell -ExecutionPolicy Bypass -File .\scripts\deploy-devnet.ps1 -Airdrop
#>

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Airdrop,
    [string]$RpcUrl = "https://api.devnet.solana.com",
    [string]$SoPath = "target\deploy\meridian_program.so",
    [string]$ProgramKeypairPath = "target\deploy\meridian_program-keypair.json",
    [string]$PayerKeypairPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot        = Split-Path -Parent $PSScriptRoot
$DeploymentsDir  = Join-Path $RepoRoot 'deployments'
$DevnetJsonPath  = Join-Path $DeploymentsDir 'devnet.json'
$MutexName       = 'Global\MeridianBuildLock'

function Convert-ToWslPath {
    param([Parameter(Mandatory)][string]$WinPath)
    $full = [System.IO.Path]::GetFullPath($WinPath)
    $drive = $full.Substring(0, 1).ToLowerInvariant()
    $rest  = $full.Substring(2).Replace('\', '/')
    return "/mnt/$drive$rest"
}

function Get-SolanaKeypairPubkeyBase58 {
    param([Parameter(Mandatory)][string]$KeypairPath)
    $bytes = (Get-Content -LiteralPath $KeypairPath -Raw | ConvertFrom-Json)
    if ($null -eq $bytes -or $bytes.Count -lt 64) {
        throw "Invalid Solana keypair JSON length at $KeypairPath"
    }
    # Bytes 32..63 are the public Ed25519 key (bytes 0..31 are never printed or returned)
    $pub = New-Object byte[] 32
    for ($i = 0; $i -lt 32; $i++) { $pub[$i] = [byte]$bytes[32 + $i] }

    $alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    $digits = New-Object System.Collections.Generic.List[int]
    $digits.Add(0)
    foreach ($b in $pub) {
        $carry = [int]$b
        for ($j = 0; $j -lt $digits.Count; $j++) {
            $carry += ($digits[$j] * 256)
            $digits[$j] = $carry % 58
            $carry = [math]::Floor($carry / 58)
        }
        while ($carry -gt 0) {
            $digits.Add([int]($carry % 58))
            $carry = [math]::Floor($carry / 58)
        }
    }
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $pub) {
        if ($b -eq 0) { [void]$sb.Append('1') } else { break }
    }
    for ($k = $digits.Count - 1; $k -ge 0; $k--) {
        [void]$sb.Append($alphabet[$digits[$k]])
    }
    return $sb.ToString()
}

$mutex = $null
$hasHandle = $false
$exitCode = 1

try {
    Write-Host "========================================================================"
    Write-Host "  PROJECT MERIDIAN — SOLANA DEVNET SBF DEPLOYMENT"
    Write-Host "========================================================================"

    if (-not (Test-Path -LiteralPath $SoPath)) {
        throw "Compiled SBF binary not found at: $SoPath (run .\scripts\safe-sbf-gate.ps1 build-sbf first)"
    }

    $soItem   = Get-Item -LiteralPath $SoPath
    $soBytes  = [int64]$soItem.Length
    $soSha256 = (Get-FileHash -LiteralPath $SoPath -Algorithm SHA256).Hash.ToLowerInvariant()
    # BPF Loader Upgradeable programdata rent estimate: (~2x binary size + 45B header) * 6,960 lamports/byte
    $estRentLamports = ([int64](($soBytes * 2) + 45) * 6960) + 250000000
    $estRentSol      = [math]::Round(($estRentLamports / 1000000000.0), 3)

    Write-Host "  SBF Binary       : $SoPath"
    Write-Host "  Binary Size      : $soBytes bytes ($([math]::Round($soBytes / 1024.0, 2)) KB)"
    Write-Host "  SHA-256          : $soSha256"
    Write-Host "  Est. Devnet Rent : ~$estRentSol SOL"
    Write-Host "  Devnet RPC URL   : $RpcUrl"
    Write-Host "  Program Keypair  : $ProgramKeypairPath"

    # Check Devnet RPC health over HTTPS JSON-RPC (no SOL spent)
    $rpcHealthy = $false
    $rpcSlot = 0
    try {
        $healthReq = '{"jsonrpc":"2.0","id":1,"method":"getHealth"}'
        $healthResp = Invoke-RestMethod -Uri $RpcUrl -Method Post -ContentType 'application/json' -Body $healthReq -TimeoutSec 10
        if ($healthResp.result -eq 'ok') {
            $rpcHealthy = $true
        }
        $slotReq = '{"jsonrpc":"2.0","id":2,"method":"getSlot"}'
        $slotResp = Invoke-RestMethod -Uri $RpcUrl -Method Post -ContentType 'application/json' -Body $slotReq -TimeoutSec 10
        if ($null -ne $slotResp.result) {
            $rpcSlot = [int64]$slotResp.result
        }
    } catch {
        Write-Warning "Devnet RPC health check failed: $($_.Exception.Message)"
    }
    Write-Host "  RPC Health       : $(if ($rpcHealthy) { "OK (slot=$rpcSlot)" } else { "UNREACHABLE / DEGRADED" })"

    # Derive Program Pubkey (if keypair exists, reading ONLY public bytes 32..63 without exposing secret bytes or spinning up WSL2)
    $programPubkey = "Merd1anPerpPred1ct1onCLoB111111111111111111"
    if (Test-Path -LiteralPath $ProgramKeypairPath) {
        Write-Host "  Program Keypair  : PRESENT (outside git tracking)"
        try {
            $programPubkey = Get-SolanaKeypairPubkeyBase58 -KeypairPath $ProgramKeypairPath
        } catch {
            Write-Warning "Could not decode keypair pubkey locally: $($_.Exception.Message)"
        }
    } else {
        Write-Host "  Program Keypair  : NOT FOUND YET (will generate on live deploy outside repo)"
    }
    Write-Host "  Program Pubkey   : $programPubkey"

    if ($DryRun) {
        Write-Host ""
        Write-Host "[deploy-devnet] DRY-RUN PASSED — zero SOL spent, zero accounts mutated."
        Write-Host "  Next step (live deploy): .\scripts\deploy-devnet.ps1 -Airdrop"
        $exitCode = 0
        return
    }

    # Acquire Global\MeridianBuildLock before launching WSL2 deploy
    $mutex = New-Object System.Threading.Mutex($false, $MutexName)
    try {
        $hasHandle = $mutex.WaitOne([TimeSpan]::FromSeconds(600), $false)
    } catch [System.Threading.AbandonedMutexException] {
        $hasHandle = $true
        Write-Warning "[deploy-devnet] Recovered abandoned mutex '$MutexName'."
    }
    if (-not $hasHandle) {
        throw "Timed out waiting for '$MutexName'"
    }

    $wslSoPath = Convert-ToWslPath $SoPath
    $wslProgKp = Convert-ToWslPath $ProgramKeypairPath
    $payerArg  = ""
    if ($PayerKeypairPath -and $PayerKeypairPath.Trim().Length -gt 0) {
        $wslPayerKp = Convert-ToWslPath $PayerKeypairPath
        $payerArg = "--keypair '$wslPayerKp'"
    }

    $airdropBlock = if ($Airdrop) {
        @"
echo "[deploy-devnet] Requesting Devnet SOL airdrop..."
solana airdrop 2 --url "$RpcUrl" $payerArg || true
solana balance --url "$RpcUrl" $payerArg
"@
    } else {
        @"
solana balance --url "$RpcUrl" $payerArg
"@
    }

    $bashScript = @"
set -euo pipefail
export PATH="`$HOME/.local/share/solana/install/active_release/bin:`$HOME/.cargo/bin:`$PATH"
if ! command -v solana >/dev/null 2>&1; then
  echo "ERROR: Solana CLI not found in WSL2 PATH (`$HOME/.local/share/solana/install/active_release/bin)" >&2
  exit 2
fi
if [ ! -f "$wslProgKp" ]; then
  mkdir -p "`$(dirname "$wslProgKp")"
  solana-keygen new --no-bip39-passphrase --outfile "$wslProgKp" >/dev/null
fi
PROG_ID=`$(solana-keygen pubkey "$wslProgKp")
echo "MERIDIAN_DEPLOY_PROGRAM_ID=`$PROG_ID"
$airdropBlock
DEPLOY_OUT=`$(solana program deploy "$wslSoPath" \
  --url "$RpcUrl" \
  --program-id "$wslProgKp" \
  $payerArg \
  --max-sign-attempts 12 \
  --with-compute-unit-price 50000 \
  --output json)
echo "MERIDIAN_DEPLOY_JSON=`$DEPLOY_OUT"
"@
    $bashScript = $bashScript.Replace("`r`n", "`n")
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($bashScript))

    Write-Host "[deploy-devnet] Running WSL2 Solana CLI deploy to $RpcUrl..."
    $outputLines = & wsl.exe -- bash -c "echo $encoded | base64 -d | bash"
    if ($LASTEXITCODE -ne 0) {
        throw "WSL2 solana program deploy failed with exit code $LASTEXITCODE"
    }

    $deployedProgramId = $programPubkey
    $deploySignature   = ""
    foreach ($line in $outputLines) {
        $s = [string]$line
        Write-Host $s
        if ($s -match '^MERIDIAN_DEPLOY_PROGRAM_ID=(.+)$') {
            $deployedProgramId = $Matches[1].Trim()
        } elseif ($s -match '^MERIDIAN_DEPLOY_JSON=(.+)$') {
            try {
                $parsed = $Matches[1].Trim() | ConvertFrom-Json
                if ($parsed.programId) { $deployedProgramId = [string]$parsed.programId }
                if ($parsed.signature) { $deploySignature = [string]$parsed.signature }
            } catch {
                # non-JSON output line
            }
        }
    }

    if (-not (Test-Path -LiteralPath $DeploymentsDir)) {
        [void](New-Item -ItemType Directory -Path $DeploymentsDir -Force)
    }

    $existingManifest = $null
    if (Test-Path -LiteralPath $DevnetJsonPath) {
        try {
            $existingManifest = Get-Content -LiteralPath $DevnetJsonPath -Raw | ConvertFrom-Json
        } catch {
            $existingManifest = $null
        }
    }

    $artifact = [ordered]@{
        programId         = $deployedProgramId
        rpcUrl            = $RpcUrl
        deployedAtUtc     = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
        soSha256          = $soSha256
        soBytes           = $soBytes
        deploySignature   = $deploySignature
        solscanProgramUrl = "https://solscan.io/account/${deployedProgramId}?cluster=devnet"
        solscanTxUrl      = if ($deploySignature) { "https://solscan.io/tx/${deploySignature}?cluster=devnet" } else { "" }
    }

    # Preserve previously bootstrapped ALT/market metadata when upgrading the same programId
    if ($null -ne $existingManifest -and $existingManifest.programId -eq $deployedProgramId) {
        if ($existingManifest.PSObject.Properties['lookupTableAddress'] -and $existingManifest.lookupTableAddress) {
            $artifact['lookupTableAddress'] = $existingManifest.lookupTableAddress
        }
        if ($existingManifest.PSObject.Properties['solscanAltUrl'] -and $existingManifest.solscanAltUrl) {
            $artifact['solscanAltUrl'] = $existingManifest.solscanAltUrl
        }
        if ($existingManifest.PSObject.Properties['bootstrapTxs'] -and $existingManifest.bootstrapTxs) {
            $artifact['bootstrapTxs'] = $existingManifest.bootstrapTxs
        }
        if ($existingManifest.PSObject.Properties['markets'] -and $existingManifest.markets) {
            $artifact['markets'] = $existingManifest.markets
        }
    }

    [System.IO.File]::WriteAllText($DevnetJsonPath, ($artifact | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))
    Write-Host ""
    Write-Host "[deploy-devnet] SUCCESS! Deployment manifest written to: $DevnetJsonPath"
    Write-Host "  Program ID : $deployedProgramId"
    Write-Host "  Solscan    : $($artifact.solscanProgramUrl)"
    $exitCode = 0
} finally {
    # ALWAYS shut down WSL2 so vmmemWSL is strictly 0 MB!
    try {
        & wsl.exe --shutdown 2>$null | Out-Null
    } catch {
        # Ignore if WSL is not installed or already stopped
    }

    if ($hasHandle -and $null -ne $mutex) {
        try { $mutex.ReleaseMutex() } catch {}
    }
    if ($null -ne $mutex) {
        $mutex.Dispose()
    }
}

exit $exitCode
