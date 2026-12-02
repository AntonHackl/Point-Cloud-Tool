# Starts the server or the Vite dev server with this checkout's ports (see .worktree-env.ps1).
param(
    [Parameter(Mandatory)]
    [ValidateSet('server', 'web')]
    [string]$Target
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root
if (-not (Test-Path -LiteralPath '.worktree-env.ps1')) { & (Join-Path $PSScriptRoot 't3-worktree-setup.ps1') }
. .\.worktree-env.ps1

switch ($Target) {
    'server' {
        pnpm --dir web build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        cargo run --release
    }
    'web' { pnpm --dir web dev }
}
exit $LASTEXITCODE
