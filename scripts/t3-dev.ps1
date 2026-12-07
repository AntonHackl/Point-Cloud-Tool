# Starts the server, the Vite dev server, or the SNAP service with this checkout's ports (see .worktree-env.ps1).
# The server starts the SNAP service itself once sam/ is set up; 'sam' runs it by hand, for example with the
# server started with POINT_CLOUD_SAM=off. It listens on POINT_CLOUD_PORT + 100 unless POINT_CLOUD_SAM_PORT is set; see sam/README.md.
param(
    [Parameter(Mandatory)]
    [ValidateSet('server', 'web', 'sam')]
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
    'sam' {
        Set-Location -LiteralPath sam
        uv run service.py
    }
}
exit $LASTEXITCODE
