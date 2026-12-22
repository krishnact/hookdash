# Run the example source/endpoint tester in Docker and print sent/received counts.
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)
$Image = if ($env:NODE_IMAGE) { $env:NODE_IMAGE } else { 'node:26-alpine' }
$Name = if ($env:TESTER_NAME) { $env:TESTER_NAME } else { 'hookrelay-example-tester' }
$ReceivePort = if ($env:RECEIVE_PORT) { $env:RECEIVE_PORT } else { '3001' }

$EnvFile = Join-Path $RepoRoot '.env'
if (Test-Path -LiteralPath $EnvFile) {
    Get-Content -LiteralPath $EnvFile | ForEach-Object {
        if ($_ -match '^\s*#' -or $_ -notmatch '=') { return }
        $key, $value = $_.Split('=', 2)
        if (-not [string]::IsNullOrWhiteSpace($key) -and -not (Test-Path "Env:$key")) {
            Set-Item -Path "Env:$key" -Value $value
        }
    }
}

$networkArgs = @()
$apiUrl = $env:HOOKRELAY_API_URL
$ingestUrl = $env:HOOKRELAY_INGEST_URL
$advertiseHost = $env:ADVERTISE_HOST

docker network inspect hookrelay_default *> $null
if ($LASTEXITCODE -eq 0) {
    $networkArgs = @('--network', 'hookrelay_default')
    if (-not $apiUrl) { $apiUrl = 'http://hookrelay:9090' }
    if (-not $ingestUrl) { $ingestUrl = 'http://ingest:9092' }
    if (-not $advertiseHost) { $advertiseHost = $Name }
} else {
    if (-not $apiUrl) { $apiUrl = 'http://host.docker.internal:9090' }
    if (-not $ingestUrl) { $ingestUrl = 'http://host.docker.internal:9092' }
    if (-not $advertiseHost) { $advertiseHost = 'host.docker.internal' }
}

docker rm -f $Name *> $null

$dockerArgs = @(
    'run', '--rm', '--name', $Name,
    '-p', "${ReceivePort}:${ReceivePort}",
    '-v', "${RepoRoot}:/work:ro",
    '-w', '/work',
    '-e', "HOOKRELAY_API_URL=$apiUrl",
    '-e', "HOOKRELAY_INGEST_URL=$ingestUrl",
    '-e', "HOOKRELAY_USERNAME=$($env:HOOKRELAY_USERNAME)",
    '-e', "HOOKRELAY_PASSWORD=$($env:HOOKRELAY_PASSWORD)",
    '-e', "ADVERTISE_HOST=$advertiseHost",
    '-e', "RECEIVE_PORT=$ReceivePort"
) + $networkArgs

if ([Environment]::UserInteractive) {
    $dockerArgs += '-i'
}

& docker @dockerArgs $Image node examples/exampleTest/example_loadtest.mjs --no-clear @args
exit $LASTEXITCODE
