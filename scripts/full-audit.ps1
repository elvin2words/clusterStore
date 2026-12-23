param(
    # Skip the STM32 firmware toolchain steps (environment check + ARM build).
    [switch]$SkipFirmware
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")

function Test-CommandAvailable([string]$Name) {
    return $null -ne (Get-Command $Name -ErrorAction SilentlyContinue)
}

$steps = @(
    @{ Name = "TypeScript checks"; Script = "check" },
    @{ Name = "Node test suite"; Script = "test" },
    @{ Name = "TypeScript build"; Script = "build" },
    @{ Name = "Reference-model tests (JS model of boot/persistence rules)"; Script = "test:reference-model" },
    @{ Name = "Overlay adapter tests"; Script = "test:overlay-adapter" },
    @{ Name = "Simulation smoke test"; Script = "sim:smoke" },
    @{ Name = "Daemon stack smoke test"; Script = "smoke:stack" },
    @{ Name = "Live readiness validation"; Script = "check:live-readiness" },
    @{ Name = "Firmware environment check"; Script = "firmware:check"; Firmware = $true; Requires = "arm-none-eabi-gcc" },
    @{ Name = "ARM firmware build"; Script = "firmware:build:arm"; Firmware = $true; Requires = "arm-none-eabi-gcc" }
)

$results = @()
$failed = $false

Push-Location $repoRoot
try {
    foreach ($step in $steps) {
        Write-Host ""
        Write-Host ("=== {0} ===" -f $step.Name) -ForegroundColor Cyan

        $isFirmware = $step.ContainsKey("Firmware") -and $step.Firmware
        if ($isFirmware -and ($SkipFirmware -or -not (Test-CommandAvailable $step.Requires))) {
            $reason = if ($SkipFirmware) { "-SkipFirmware" } else { "$($step.Requires) not on PATH" }
            Write-Host ("SKIP ({0})" -f $reason) -ForegroundColor Yellow
            $results += [pscustomobject]@{ Name = $step.Name; Status = "SKIP"; Seconds = 0 }
            continue
        }

        $started = Get-Date
        # Native commands do not throw on non-zero exit codes; check explicitly.
        & cmd /c npm run $step.Script
        $exitCode = $LASTEXITCODE
        $duration = [Math]::Round(((Get-Date) - $started).TotalSeconds, 2)
        $status = if ($exitCode -eq 0) { "PASS" } else { "FAIL" }
        $results += [pscustomobject]@{ Name = $step.Name; Status = $status; Seconds = $duration }

        if ($exitCode -ne 0) {
            $failed = $true
            Write-Host ""
            Write-Host ("Audit failed during: {0} (exit code {1})" -f $step.Name, $exitCode) -ForegroundColor Red
            break
        }
    }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host "=== Audit Summary ===" -ForegroundColor Green
$results | Format-Table -AutoSize

if ($failed) {
    exit 1
}
