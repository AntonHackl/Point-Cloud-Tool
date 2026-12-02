import { defineConfig } from 'vite'

// Each checkout gets its own ports from .worktree-env.ps1 / .sh; defaults are for the main checkout.
const serverPort = process.env.POINT_CLOUD_PORT || '3000'
const webPort = Number(process.env.POINT_CLOUD_WEB_PORT || 5173)

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    proxy: { '/api': `http://127.0.0.1:${serverPort}` },
  },
})
