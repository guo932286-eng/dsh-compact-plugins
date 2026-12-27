import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function step(title) {
  console.log(`\n========================================\n${title}\n========================================`)
}

// Gate 0: Optional External AST Refactor Audit (pass AST_AUDIT_SCRIPT=/path/to/ast-refactor-audit.mjs)
const astScript = String(process.env.AST_AUDIT_SCRIPT || '').trim()
if (astScript && fs.existsSync(astScript)) {
  step('Gate 0: AST static audit (0 undeclared, 0 layer violations, 0 circular deps)')
  execFileSync(
    process.execPath,
    [astScript, path.join(ROOT, 'packages', 'compact-core'), '--strict-cycles'],
    { cwd: ROOT, stdio: 'inherit' }
  )
} else {
  console.log('[Gate 0] AST_AUDIT_SCRIPT not set; relying on Gate 1 built-in 5-layer DAG + syntax check.')
}

// Gate 1: Static & Drift & 5-Layer DAG & Schema Check
step('Gate 1: Static syntax, LF, sync-core SHA drift, 5-layer DAG, schema & privacy check')
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
})

// Gate 2 & 3: Full Test Matrix (TAP) + 6-Axis Stress Suite
step('Gate 2 & 3: Full Unit + Contract Acceptance Suite (TAP) + 6-Axis Stress')
const companionTests = fs
  .readdirSync(path.join(ROOT, 'packages', 'dsh-companion-compact', 'test'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => path.join(ROOT, 'packages', 'dsh-companion-compact', 'test', f))
const workfishTests = fs
  .readdirSync(path.join(ROOT, 'packages', 'dsh-workfish-compact', 'test'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => path.join(ROOT, 'packages', 'dsh-workfish-compact', 'test', f))

const tapOut = execFileSync(
  process.execPath,
  ['--test', '--test-reporter=tap', ...companionTests, ...workfishTests],
  { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
)
const summaryLines = tapOut
  .split('\n')
  .filter((l) => /^# (?:tests|pass|fail|cancelled|skipped|duration_ms)\b/.test(l))
console.log(summaryLines.join('\n'))
if (!/^# fail 0$/m.test(tapOut)) {
  console.error('[Gate 2/3] FAILED: non-zero test failures!')
  process.exit(1)
}

execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'stress-compact.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
})

// Gate 4: Slim Pack + Whitelist & Script Consistency + Cold-Start Extraction + Zero-Privacy Scan
step('Gate 4: Slim dual-form packaging + whitelist + scripts consistency + cold-start /tmp + privacy scan')

// 4.0 Verify bundled scripts/* self-consistency (no broken legacy lib/core/* references)
const scriptsDir = path.join(ROOT, 'scripts')
const brokenScriptRefs = [
  /lib\/core\/(?:config|self-update|settings-schema|preset|runtime|curation|memu-coordination)\.mjs/,
  /from\s+['"]\.\/plugin-factory\.mjs['"]/,
]
for (const entry of fs.readdirSync(scriptsDir)) {
  if (!entry.endsWith('.mjs')) continue
  const full = path.join(scriptsDir, entry)
  execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' })
  if (entry === 'release-gate.mjs') continue
  const text = fs.readFileSync(full, 'utf8')
  for (const re of brokenScriptRefs) {
    if (re.test(text)) {
      throw new Error(`Bundled script scripts/${entry} contains stale pre-M2 path matching ${re}`)
    }
  }
}
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-to-fish-suite.mjs'), '--check'], {
  cwd: ROOT,
  stdio: 'inherit',
})
console.log('[Gate 4] Bundled scripts/* self-consistency PASS')

execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-all.mjs'), '--strict'], {
  cwd: ROOT,
  stdio: 'inherit',
})

const distDir = path.join(ROOT, 'dist')
const selfUpdateMod = await import(
  pathToFileURL(path.join(ROOT, 'packages', 'compact-core', 'lib', 'host', 'self-update.mjs')).href
)
const checksumText = fs.readFileSync(path.join(distDir, 'SHA256SUMS.txt'), 'utf8')
const expectedSums = new Map()
for (const line of checksumText.trim().split('\n')) {
  const m = line.match(/^([0-9a-f]{64})\s+(.+)$/)
  if (m) expectedSums.set(m[2].trim(), m[1])
}

const PRIVACY_RE = /\/root\/(?:\.dsh|workspace)|\/storage\/emulated\/\d+\/|\b(?:SESSDATA\s*=\s*[A-Za-z0-9%_-]{8,}|bili_jct\s*=\s*[0-9a-fA-F]{12,}|fbo_[A-Za-z0-9_-]{8,})\b/
const EXPECTED_FILES_WHITELIST = ['lib', 'cordis.patch.yml', 'README.md', 'LICENSE', 'NOTICE']

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const srcZipName = `dsh-compact-plugins-v${rootPkg.version}-src.zip`
const srcZipPath = path.join(distDir, srcZipName)
if (!fs.existsSync(srcZipPath)) {
  throw new Error(`Missing clean source archive ${srcZipPath}`)
}
const actualZipSha = crypto.createHash('sha256').update(fs.readFileSync(srcZipPath)).digest('hex')
if (expectedSums.get(srcZipName) !== actualZipSha) {
  throw new Error(`SHA256SUMS mismatch for ${srcZipName}`)
}
console.log(
  `[Gate 4] Clean source archive PASS: ${srcZipName} (${(fs.statSync(srcZipPath).size / 1024).toFixed(1)} KB)`
)

for (const pkgName of ['dsh-companion-compact', 'dsh-workfish-compact']) {
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'packages', pkgName, 'package.json'), 'utf8')
  )
  // Exact files whitelist verification
  const filesList = Array.isArray(pkgJson.files) ? pkgJson.files : []
  for (const req of EXPECTED_FILES_WHITELIST) {
    if (!filesList.includes(req)) {
      throw new Error(`${pkgName}/package.json#files missing required entry "${req}"`)
    }
  }
  if (filesList.some((f) => f === 'test' || f.includes('client-src'))) {
    throw new Error(`${pkgName}/package.json#files contains forbidden entry: ${filesList.join(', ')}`)
  }

  const tgzName = `${pkgName}-${pkgJson.version}.tgz`
  const tgzPath = path.join(distDir, tgzName)
  if (!fs.existsSync(tgzPath)) throw new Error(`Missing tarball ${tgzPath}`)

  const actualSha = crypto.createHash('sha256').update(fs.readFileSync(tgzPath)).digest('hex')
  if (expectedSums.get(tgzName) !== actualSha) {
    throw new Error(`SHA256SUMS mismatch for ${tgzName}`)
  }

  if (typeof selfUpdateMod.inspectPackageTarball === 'function') {
    const inspect = selfUpdateMod.inspectPackageTarball(fs.readFileSync(tgzPath), {
      packageName: pkgName,
      expectedVersion: pkgJson.version,
      expectedSha256: actualSha,
    })
    console.log(`[Gate 4] inspectPackageTarball OK for ${tgzName} (version=${inspect.version}, sha256Verified=${inspect.sha256Verified})`)
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `release-gate-${pkgName}-`))
  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', tmpDir], { stdio: 'inherit' })
    const unpackedPkgDir = path.join(tmpDir, 'package')
    if (fs.existsSync(path.join(unpackedPkgDir, 'test'))) {
      throw new Error(`Tarball ${tgzName} unexpectedly contains test/ directory!`)
    }
    if (fs.existsSync(path.join(unpackedPkgDir, 'lib', 'client-src'))) {
      throw new Error(`Tarball ${tgzName} unexpectedly contains lib/client-src!`)
    }
    if (!fs.existsSync(path.join(unpackedPkgDir, 'NOTICE'))) {
      throw new Error(`Tarball ${tgzName} missing NOTICE!`)
    }
    const mod = await import(pathToFileURL(path.join(unpackedPkgDir, 'lib', 'index.js')).href)
    if (mod.name !== pkgName || typeof mod.apply !== 'function') {
      throw new Error(`Cold-start import invalid for ${tgzName}`)
    }
    const selfCheck = mod.runSelfCheck({}, { dshHome: tmpDir })
    if (!selfCheck.ok) {
      throw new Error(`Cold-start runSelfCheck failed for ${tgzName}: ${selfCheck.summary}`)
    }
    let totalBytes = 0
    let fileCount = 0
    const scanDir = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name)
        if (e.isDirectory()) scanDir(full)
        else if (e.isFile()) {
          fileCount += 1
          const buf = fs.readFileSync(full)
          totalBytes += buf.length
          const text = buf.toString('utf8')
          if (PRIVACY_RE.test(text)) {
            throw new Error(`Privacy leak detected in unpacked ${tgzName}:${path.relative(unpackedPkgDir, full)}`)
          }
        }
      }
    }
    scanDir(unpackedPkgDir)
    const tgzKb = (fs.statSync(tgzPath).size / 1024).toFixed(1)
    const unpackedKb = (totalBytes / 1024).toFixed(1)
    console.log(
      `[Gate 4] Cold-start & privacy scan PASS: ${tgzName} (${tgzKb} KB packed / ${unpackedKb} KB unpacked, ${fileCount} files, selfCheck=${selfCheck.passed}/${selfCheck.total})`
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

console.log('\n✅ ALL 5 RELEASE GATES (GATE 0–4) PASSED!')
