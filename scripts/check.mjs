import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ERRORS = []

function walkJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJsFiles(full, out)
    else if (/\.(?:m?js)$/.test(entry.name)) out.push(full)
  }
  return out
}

// 1. sync-core 零漂移校验
try {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-core.mjs'), '--check'], {
    cwd: ROOT,
    stdio: 'inherit',
  })
} catch {
  ERRORS.push('sync-core --check failed (generated package lib/ drifted from compact-core)')
}

// 2. 全仓 JS 语法校验 + LF 换行检查 + 零宿主版本号硬判断 + 隐私路径零残留检查
const PRIVACY_PATTERNS = [
  { label: 'hardcoded /root/ path', re: /\/root\/(?:\.dsh|workspace)/ },
  { label: 'hardcoded /storage/emulated/ path', re: /\/storage\/emulated\/\d+\// },
  { label: 'hardcoded private credential', re: /\b(?:SESSDATA\s*=\s*[A-Za-z0-9%_-]{8,}|bili_jct\s*=\s*[0-9a-fA-F]{12,}|fbo_[A-Za-z0-9_-]{8,})\b/ },
]

const HOST_VER_HARDCODE_RE = /(?:dshVersion|hostVersion)\s*(?:===|!==|>=|<=|>|<|\.startsWith)\s*['"]0\.[234]/

const runtimeFiles = [
  ...walkJsFiles(path.join(ROOT, 'packages', 'compact-core')),
  ...walkJsFiles(path.join(ROOT, 'packages', 'dsh-companion-compact', 'lib')),
  ...walkJsFiles(path.join(ROOT, 'packages', 'dsh-workfish-compact', 'lib')),
  ...walkJsFiles(path.join(ROOT, 'scripts')),
]

for (const file of runtimeFiles) {
  const rel = path.relative(ROOT, file)
  const raw = fs.readFileSync(file, 'utf8')
  if (raw.includes('\r\n')) {
    ERRORS.push(`CRLF detected in ${rel}`)
  }
  // Syntax check (skip IIFE client fragments under ui/)
  if (!rel.startsWith(path.join('packages', 'compact-core', 'ui'))) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
    } catch (err) {
      ERRORS.push(`Syntax error in ${rel}: ${err.stderr?.toString() || err.message}`)
    }
  }
  if (HOST_VER_HARDCODE_RE.test(raw)) {
    ERRORS.push(`Hardcoded host version comparison found in ${rel}`)
  }
  if (!rel.startsWith('scripts/')) {
    for (const p of PRIVACY_PATTERNS) {
      if (p.re.test(raw)) {
        ERRORS.push(`Privacy leak (${p.label}) in ${rel}`)
      }
    }
  }
}

// 3. 五层单向 DAG 依赖门禁（contracts(0) → core(1) → storage(2) → host(3) → application(4)）
const LAYER_RANK = Object.freeze({
  contracts: 0,
  core: 1,
  storage: 2,
  host: 3,
  application: 4,
})
const PURE_IMPURE_BUILTINS = new Set([
  'fs', 'fs/promises', 'child_process', 'worker_threads', 'net', 'http', 'https',
  'http2', 'tls', 'dgram', 'dns', 'dns/promises', 'sqlite', 'cluster', 'readline',
  'readline/promises', 'repl', 'vm',
])
const coreLibRoot = path.join(ROOT, 'packages', 'compact-core', 'lib')
for (const file of walkJsFiles(coreLibRoot)) {
  const rel = path.relative(coreLibRoot, file).replace(/\\/g, '/')
  const layer = rel.split('/')[0]
  if (!(layer in LAYER_RANK)) continue
  const srcRank = LAYER_RANK[layer]
  const code = fs.readFileSync(file, 'utf8')
  const specs = [...code.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
  for (const spec of specs) {
    if (spec.startsWith('node:')) {
      const bare = spec.slice(5)
      if (srcRank <= 1 && PURE_IMPURE_BUILTINS.has(bare)) {
        ERRORS.push(`Pure layer I/O violation: ${rel} imports "${spec}"`)
      }
      continue
    }
    if (!spec.startsWith('.')) continue
    const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
    const targetLayer = targetRel.split('/')[0]
    if (targetLayer in LAYER_RANK && LAYER_RANK[targetLayer] > srcRank) {
      ERRORS.push(
        `5-layer DAG violation: ${rel} (${layer}:${srcRank}) -> ${targetRel} (${targetLayer}:${LAYER_RANK[targetLayer]})`
      )
    }
  }
}

// 4. 两包 settings-schema 与 DEFAULT_CONFIG & WEB_ROUTE_POLICY 静态对齐
for (const pkgName of ['dsh-companion-compact', 'dsh-workfish-compact']) {
  const pkgDir = path.join(ROOT, 'packages', pkgName)
  const cfgMod = await import(pathToFileURL(path.join(pkgDir, 'lib', 'storage', 'config.mjs')).href)
  const schemaMod = await import(pathToFileURL(path.join(pkgDir, 'lib', 'contracts', 'settings-schema.mjs')).href)
  const presetMod = await import(pathToFileURL(path.join(pkgDir, 'lib', 'contracts', 'preset.mjs')).href)
  const webMod = await import(pathToFileURL(path.join(pkgDir, 'lib', 'application', 'web-api.mjs')).href)

  const align = schemaMod.checkConfigSchemaAlignment(cfgMod.DEFAULT_CONFIG, {
    supportProfiles: presetMod.PRESET.supportProfiles,
  })
  if (!align.ok) {
    ERRORS.push(
      `${pkgName} DEFAULT_CONFIG / SETTINGS_SCHEMA mismatch: missing=${align.missingInConfig.join(',')} extra=${align.extraInConfig.join(',')}`
    )
  }
  if (webMod.WEB_ROUTE_POLICY.length !== webMod.routes.length) {
    ERRORS.push(
      `${pkgName} WEB_ROUTE_POLICY (${webMod.WEB_ROUTE_POLICY.length}) != routes (${webMod.routes.length})`
    )
  }
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  if (Array.isArray(pkgJson.files) && pkgJson.files.includes('test')) {
    ERRORS.push(`${pkgName}/package.json#files must not ship test/ in runtime tarball`)
  }
}

if (ERRORS.length > 0) {
  console.error('\n[Gate 1: check] FAILED:')
  for (const e of ERRORS) console.error(`  - ${e}`)
  process.exit(1)
}

console.log(`[Gate 1: check] PASS (${runtimeFiles.length} runtime files verified, 0 drift, 0 syntax/CRLF/privacy/schema issues)`)
