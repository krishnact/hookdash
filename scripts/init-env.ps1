Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$ExampleFile = Join-Path $RepoRoot '.env.example'
$EnvFile = Join-Path $RepoRoot '.env'

if (-not (Test-Path -LiteralPath $ExampleFile -PathType Leaf)) {
    Write-Error "Error: $ExampleFile not found."
    exit 1
}

if (Test-Path -LiteralPath $EnvFile) {
    Write-Output ".env already exists at $EnvFile; leaving it unchanged."
    exit 0
}

function New-RandomHexSecret {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}

$outputLines = foreach ($line in Get-Content -LiteralPath $ExampleFile) {
    if ($line -match '^\s*#' -or $line -eq '') {
        $line
    } elseif ($line -match '^([^=]+)=GENERATE_SECRET$') {
        $key = $matches[1]
        "$key=$(New-RandomHexSecret)"
    } else {
        $line
    }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($EnvFile, [string[]]$outputLines, $utf8NoBom)

foreach ($sub in @('postgres', 'redis', 'spool')) {
    $dir = Join-Path $RepoRoot (Join-Path 'data' $sub)
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

Write-Output "Created $EnvFile from $ExampleFile with generated secrets."
Write-Output "Created local data directories under $RepoRoot\data\{postgres,redis,spool}."

$ExampleConfig = Join-Path $RepoRoot 'hookrelay.config.example.yml'
$TargetConfig = Join-Path $RepoRoot 'hookrelay.config.yml'

if ((Test-Path -LiteralPath $ExampleConfig -PathType Leaf) -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
    $answer = Read-Host 'Import sample sources and endpoints into hookrelay.config.yml? [y/N]'
    if ($answer -match '^(y|yes)$') {
        if (Test-Path -LiteralPath $TargetConfig -PathType Leaf) {
            $overwrite = Read-Host 'hookrelay.config.yml already exists. Overwrite it with sample sources and endpoints? [y/N]'
            if ($overwrite -match '^(y|yes)$') {
                Copy-Item -LiteralPath $ExampleConfig -Destination $TargetConfig -Force
                Write-Output "Copied sample sources and endpoints to $TargetConfig."
                Write-Output "Tip: run 'node examples/receiver.mjs' to test the two sample destinations on port 3001."
            } else {
                Write-Output "Kept existing $TargetConfig unchanged."
            }
        } else {
            Copy-Item -LiteralPath $ExampleConfig -Destination $TargetConfig -Force
            Write-Output "Copied sample sources and endpoints to $TargetConfig."
            Write-Output "Tip: run 'node examples/receiver.mjs' to test the two sample destinations on port 3001."
        }
    } elseif (-not (Test-Path -LiteralPath $TargetConfig)) {
        Write-Output "Skipped sample import. Create $TargetConfig as a file before running 'docker compose up'."
    }
}

Write-Output "Reminder: set SERVER_BIND_IP in $EnvFile to your host IP (not 127.0.0.1 or 0.0.0.0)."
