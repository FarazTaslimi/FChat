import { execFileSync } from 'node:child_process'

// Build the API bundle, then start the server.
execFileSync(process.execPath, ['scripts/build-server.mjs'], { stdio: 'inherit' })
await import('../dist/server/index.mjs')
