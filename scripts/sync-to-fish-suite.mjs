import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE_LIB_DIR = path.join(ROOT, 'packages', 'compact-core', 'lib')

const checkOnly = process.argv.includes('--check')
const targetArg = process.argv.find((a) => a.startsWith('--target='))
const SUITE_ROOT = targetArg
  ? path.resolve(targetArg.slice('--target='.length))
  : path.resolve(ROOT, '..', 'dsh-fish-suite')
const SUITE_COMPACT_CORE = path.join(SUITE_ROOT, 'lib', 'modules', 'compact', 'core')

// 100% 共享无 preset 耦合的安全底座模块（五层源路径 -> 扁平 core 目标文件名）
const SYNC_MODULES = [
  { srcRel: 'storage/file-lock.mjs', destName: 'file-lock.mjs' },
  { srcRel: 'contracts/host-compat.mjs', destName: 'host-compat.mjs' },
  { srcRel: 'host/memu-coordination.mjs', destName: 'memu-coordination.mjs' },
  { srcRel: 'storage/cold-archive.mjs', destName: 'cold-archive.mjs' },
  { srcRel: 'host/curation.mjs', destName: 'curation.mjs' },
  { srcRel: 'storage/zstd.mjs', destName: 'zstd.mjs' },
  { srcRel: 'storage/zstd-frame-index.mjs', destName: 'zstd-frame-index.mjs' },
  { srcRel: 'host/sessions.mjs', destName: 'sessions.mjs' },
]

// 1. 验证所有五层源文件均存在（--check 模式只验源映射，不要求宿主机存在 dsh-fish-suite）
const missingSources = []
for (const mod of SYNC_MODULES) {
  const src = path.join(CORE_LIB_DIR, mod.srcRel)
  if (!fs.existsSync(src)) missingSources.push(mod.srcRel)
}
if (missingSources.length > 0) {
  console.error(`[sync-to-fish-suite] missing source module(s): ${missingSources.join(', ')}`)
  process.exit(1)
}
if (checkOnly) {
  console.log(`[sync-to-fish-suite] --check PASS (${SYNC_MODULES.length} 5-layer sources verified)`)
  process.exit(0)
}

if (!fs.existsSync(SUITE_COMPACT_CORE)) {
  console.error(`[sync-to-fish-suite] target dir not found: ${SUITE_COMPACT_CORE}`)
  process.exit(1)
}

function flattenLayerImports(code) {
  return code.replace(
    /(\bfrom\s+['"]|\bimport\s*\(\s*['"])\.\.\/(?:contracts|core|storage|host|application)\/([^'"]+)(['"])/g,
    '$1./$2$3'
  )
}

for (const mod of SYNC_MODULES) {
  const src = path.join(CORE_LIB_DIR, mod.srcRel)
  const dest = path.join(SUITE_COMPACT_CORE, mod.destName)
  const raw = fs.readFileSync(src, 'utf8')
  fs.writeFileSync(dest, flattenLayerImports(raw), 'utf8')
  console.log(`[sync-to-fish-suite] synced ${mod.srcRel} -> ${path.relative(SUITE_ROOT, dest)}`)
}
