import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE_DIR = path.join(ROOT, 'packages', 'compact-core', 'lib', 'core')

const targetArg = process.argv.find((a) => a.startsWith('--target='))
const SUITE_ROOT = targetArg
  ? path.resolve(targetArg.slice('--target='.length))
  : path.resolve(ROOT, '..', 'dsh-fish-suite')
const SUITE_COMPACT_CORE = path.join(SUITE_ROOT, 'lib', 'modules', 'compact', 'core')

// 100% 共享无 preset 耦合的安全底座模块
const SYNC_FILES = [
  'file-lock.mjs',
  'host-compat.mjs',
  'memu-coordination.mjs',
  'cold-archive.mjs',
  'curation.mjs',
  'zstd.mjs',
  'sessions.mjs',
]

if (!fs.existsSync(SUITE_COMPACT_CORE)) {
  console.error(`[sync-to-fish-suite] target dir not found: ${SUITE_COMPACT_CORE}`)
  process.exit(1)
}

for (const file of SYNC_FILES) {
  const src = path.join(CORE_DIR, file)
  const dest = path.join(SUITE_COMPACT_CORE, file)
  fs.copyFileSync(src, dest)
  console.log(`[sync-to-fish-suite] synced ${file} -> ${path.relative(SUITE_ROOT, dest)}`)
}
