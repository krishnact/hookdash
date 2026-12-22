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

function Get-LinuxIds {
    $wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
    if ($wsl) {
        try {
            $uid = ((& wsl.exe -e id -u) | Select-Object -Last 1).ToString().Trim()
            $gid = ((& wsl.exe -e id -g) | Select-Object -Last 1).ToString().Trim()
            if ($uid -match '^\d+$' -and $gid -match '^\d+$' -and $uid -ne '0') {
                return @{ PUID = $uid; PGID = $gid; Source = 'WSL' }
            }
        } catch {
            # Fall through to the shared default.
        }
    }

    Write-Warning "Could not read a non-root Linux uid from WSL. Using 1000:1000 so every Compose service shares one user."
    return @{ PUID = '1000'; PGID = '1000'; Source = 'default' }
}

function Set-EnvAssignment {
    param(
        [Parameter(Mandatory = $true)][string]$File,
        [Parameter(Mandatory = $true)][string]$Key,
        [Parameter(Mandatory = $true)][string]$Value
    )

    $lines = @()
    if (Test-Path -LiteralPath $File) {
        $lines = [System.IO.File]::ReadAllLines($File)
    }

    $found = $false
    $result = New-Object System.Collections.Generic.List[string]
    foreach ($line in $lines) {
        if ($line -match ("^#?\s*" + [regex]::Escape($Key) + "=")) {
            if (-not $found) {
                [void]$result.Add("$Key=$Value")
                $found = $true
            }
        } else {
            [void]$result.Add($line)
        }
    }
    if (-not $found) {
        [void]$result.Add("$Key=$Value")
    }

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllLines($File, $result.ToArray(), $utf8NoBom)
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

$ids = Get-LinuxIds
$createdEnv = $false

if (-not (Test-Path -LiteralPath $EnvFile)) {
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
    $createdEnv = $true
}

Set-EnvAssignment -File $EnvFile -Key 'PUID' -Value $ids.PUID
Set-EnvAssignment -File $EnvFile -Key 'PGID' -Value $ids.PGID

foreach ($sub in @(
    'postgres',
    'redis',
    'wal',
    'spool\pending',
    'spool\rejected',
    'spool\recycle-bin',
    'spool\.tmp',
    'kafka',
    'rabbitmq'
)) {
    $dir = Join-Path $RepoRoot (Join-Path 'data' $sub)
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

if ($createdEnv) {
    Write-Output "Created $EnvFile from $ExampleFile with generated secrets."
} else {
    Write-Output "Updated $EnvFile so Compose runs as $($ids.PUID):$($ids.PGID). Other values were left unchanged."
}
Write-Output "Created local data directories under $RepoRoot\data\{postgres,redis,wal,spool,kafka,rabbitmq}."
Write-Output "Compose services (postgres, redis, hookrelay, ingest, worker) run as $($ids.PUID):$($ids.PGID) ($($ids.Source))."
Write-Output "Tip: manage sources, endpoints, users, SSO, and limits directly in the Web UI (no YAML config required)."
Write-Output "Reminder: set SERVER_BIND_IP in $EnvFile to your host IP (not 127.0.0.1 or 0.0.0.0)."
