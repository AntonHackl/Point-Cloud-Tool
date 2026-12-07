# Point Cloud Tool: agent notes

## Environment

- Each T3 chat usually runs in its own git worktree. `scripts/t3-worktree-setup.ps1` prepares it and writes `.worktree-env.ps1` / `.worktree-env.sh` (ignored by git).
- Load that file before running the server, Vite or Cargo: `. .\.worktree-env.ps1` in PowerShell, `source .worktree-env.sh` in Bash. If it is missing, run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/t3-worktree-setup.ps1`.
- It sets this checkout's ports: `POINT_CLOUD_PORT` (Rust server) and `POINT_CLOUD_WEB_PORT` (Vite, which proxies `/api` to `POINT_CLOUD_PORT`). Never assume 3000 or 5173; another chat may be using them. "Address in use" means a port is taken, not that your server is already running.
- `scripts/t3-dev.ps1 server` builds the viewer and runs the server; `scripts/t3-dev.ps1 web` starts Vite.
- The server starts the SNAP service (`sam/service.py`, the Segment tool's model) at its port + 100 when `sam/.venv` exists. It holds about 1 GB of GPU memory per checkout: set `POINT_CLOUD_SAM=off` when the Segment tool isn't needed, and stop a service started by hand (`scripts/t3-dev.ps1 sam`) before the GPU is needed elsewhere, such as for `sam/evaluate.py`.
- The web app uses pnpm (`pnpm --dir web install --frozen-lockfile`, `pnpm --dir web build`). Do not use npm; it would create a `package-lock.json`.
- Rust builds go through sccache (`RUSTC_WRAPPER`), so a fresh worktree reuses compiled dependencies.
- Delete worktrees through T3, not with `git worktree remove`: on Windows Git follows the junctions in pnpm's `node_modules` and leaves folders behind.

## Data

- Where the server keeps plot workspaces on disk (`%LOCALAPPDATA%\point-cloud-tool\plots`, or `POINT_CLOUD_DATA_DIR`), all checkouts share them. They contain real annotation work.
- Do not make edits through the API or the viewer on existing plots unless asked. For tests, import a throwaway copy of a file.
- Do not run two servers on the same plot at the same time; both would write its edit log.
