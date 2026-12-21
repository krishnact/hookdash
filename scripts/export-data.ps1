<#
.SYNOPSIS
  Export all hookrelay data (PostgreSQL 19 dump, durable disk spool, and YAML config)
  into a portable zip archive for migration.
.EXAMPLE
  .\scripts\export-data.ps1
  .\scripts\export-data.ps1 -OutFile .\backup.zip
#>
param(
    [string]$OutFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$DataDir = if ($env:DATA_DIR) { $env:DATA_DIR } else { Join-Path $RepoRoot 'data' }
$PgUser = if ($env:POSTGRES_USER) { $env:POSTGRES_USER } else { 'hookrelay' }
$PgDb = if ($env:POSTGRES_DB) { $env:POSTGRES_DB } else { 'hookrelay' }
$Stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')

if (-not $OutFile) {
    $OutFile = Join-Path $RepoRoot "hookrelay-migration-$Stamp.zip"
}

$StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hookrelay-export-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

try {
    Write-Output "Exporting hookrelay data to $OutFile ..."
    $DumpFile = Join-Path $StageDir 'postgres.sql'

    Push-Location $RepoRoot
    try {
        $pgRunning = $false
        if (Get-Command docker -ErrorAction SilentlyContinue) {
            $psOut = docker compose ps --status running postgres 2>$null
            if ($psOut -match 'postgres') { $pgRunning = $true }
        }

        if ($pgRunning) {
            Write-Output "  -> Dumping PostgreSQL via docker compose (user=$PgUser, db=$PgDb)..."
            docker compose exec -T postgres pg_dump -U $PgUser -d $PgDb --clean --if-exists --no-owner --no-privileges | Set-Content -Path $DumpFile -Encoding UTF8
        } elseif ($env:DATABASE_URL -and (Get-Command pg_dump -ErrorAction SilentlyContinue)) {
            Write-Output "  -> Dumping PostgreSQL via DATABASE_URL..."
            pg_dump $env:DATABASE_URL --clean --if-exists --no-owner --no-privileges | Set-Content -Path $DumpFile -Encoding UTF8
        } else {
            throw 'PostgreSQL container is not running and DATABASE_URL/pg_dump is unavailable.'
        }
    } finally {
        Pop-Location
    }

    $SpoolDir = Join-Path $DataDir 'spool'
    $HasSpool = Test-Path -LiteralPath $SpoolDir -PathType Container
    if ($HasSpool) {
        Write-Output "  -> Copying disk spool from $SpoolDir ..."
        Copy-Item -LiteralPath $SpoolDir -Destination (Join-Path $StageDir 'spool') -Recurse -Force
    }

    $ConfigFile = Join-Path $RepoRoot 'hookrelay.config.yml'
    $HasConfig = Test-Path -LiteralPath $ConfigFile -PathType Leaf
    if ($HasConfig) {
        Write-Output '  -> Including hookrelay.config.yml ...'
        Copy-Item -LiteralPath $ConfigFile -Destination (Join-Path $StageDir 'hookrelay.config.yml') -Force
    }

    $Manifest = @{
        format = 'hookrelay-migration'
        version = 1
        exported_at = (Get-Date).ToUniversalTime().ToString('o')
        postgres_db = $PgDb
        includes_spool = $HasSpool
        includes_config = $HasConfig
    } | ConvertTo-Json
    Set-Content -Path (Join-Path $StageDir 'manifest.json') -Value $Manifest -Encoding UTF8

    if (Test-Path -LiteralPath $OutFile) {
        Remove-Item -LiteralPath $OutFile -Force
    }
    Compress-Archive -Path (Join-Path $StageDir '*') -DestinationPath $OutFile
    Write-Output "Done! Migration archive created: $OutFile"
    Write-Output 'Note: Copy your .env separately over a secure channel (it is excluded for safety).'
} finally {
    Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
}
