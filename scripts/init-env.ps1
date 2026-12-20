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

Write-Output "Created $EnvFile from $ExampleFile with generated secrets."
Write-Output "Reminder: set SERVER_BIND_IP in $EnvFile to your host IP (not 127.0.0.1 or 0.0.0.0)."
