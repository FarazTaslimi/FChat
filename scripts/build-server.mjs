import { build } from 'esbuild'
import { mkdirSync } from 'node:fs'

mkdirSync('dist/server', { recursive: true })
await build({
  entryPoints: ['src/server/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  outfile: 'dist/server/index.mjs',
  sourcemap: false,
  logLevel: 'info',
})
