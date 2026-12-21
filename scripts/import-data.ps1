<#
.SYNOPSIS
  Import a hookrelay migration zip archive created by scripts/export-data.ps1.
.EXAMPLE
  .\scripts\import-data.ps1 -Archive .\hookrelay-migration-20261220-165000.zip
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$Archive,
    [switch]$Yes
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Archive -PathType Leaf)) {
    throw "Archive not found: $Archive"
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$DataDir = if ($env:DATA_DIR) { $env:DATA_DIR } else { Join-Path $RepoRoot 'data' }
$PgUser = if ($env:POSTGRES_USER) { $env:POSTGRES_USER } else { 'hookrelay' }
$PgDb = if ($env:POSTGRES_DB) { $env:POSTGRES_DB } else { 'hookrelay' }

if (-not $Yes) {
    $ans = Read-Host "This will overwrite tables in PostgreSQL ($PgDb) and restore spool data from $Archive. Continue? [y/N]"
    if ($ans -notmatch '^(y|yes)$') {
        Write-Output 'Aborted.'
        exit 0
    }
}

$StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hookrelay-import-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

try {
    Write-Output "Extracting $Archive ..."
    Expand-Archive -LiteralPath $Archive -DestinationPath $StageDir -Force

    $DumpFile = Join-Path $StageDir 'postgres.sql'
    if (-not (Test-Path -LiteralPath $DumpFile -PathType Leaf)) {
        throw 'postgres.sql missing from archive.'
    }

    Push-Location $RepoRoot
    try {
        $pgRunning = $false
        if (Get-Command docker -ErrorAction SilentlyContinue) {
            $psOut = docker compose ps --status running postgres 2>$null
            if ($psOut -match 'postgres') { $pgRunning = $true }
        }

        if ($pgRunning) {
            Write-Output "  -> Restoring PostgreSQL via docker compose (user=$PgUser, db=$PgDb)..."
            Get-Content -LiteralPath $DumpFile -Raw | docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U $PgUser -d $PgDb
        } elseif ($env:DATABASE_URL -and (Get-Command psql -ErrorAction SilentlyContinue)) {
            Write-Output '  -> Restoring PostgreSQL via DATABASE_URL...'
            Get-Content -LiteralPath $DumpFile -Raw | psql -v ON_ERROR_STOP=1 $env:DATABASE_URL
        } else {
            throw 'PostgreSQL container is not running and DATABASE_URL/psql is unavailable.'
        }
    } finally {
        Pop-Location
    }

    $SpoolSrc = Join-Path $StageDir 'spool'
    if (Test-Path -LiteralPath $SpoolSrc -PathType Container) {
        Write-Output "  -> Restoring disk spool into $(Join-Path $DataDir 'spool') ..."
        New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
        Copy-Item -LiteralPath $SpoolSrc -Destination $DataDir -Recurse -Force
    }

    $ConfigSrc = Join-Path $StageDir 'hookrelay.config.yml'
    $ConfigDst = Join-Path $RepoRoot 'hookrelay.config.yml'
    if (Test-Path -LiteralPath $ConfigSrc -PathType Leaf) {
        if (-not (Test-Path -LiteralPath $ConfigDst)) {
            Copy-Item -LiteralPath $ConfigSrc -Destination $ConfigDst -Force
            Write-Output '  -> Installed hookrelay.config.yml'
        } else {
            Write-Output '  -> Kept existing hookrelay.config.yml.'
        }
    }

    Write-Output 'Import complete!'
    Write-Output 'Next steps: restart hookrelay and worker pods, then verify GET /readyz.'
} finally {
    Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
}
