import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'dist')
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const pkgDirs = [
  path.join(root, 'packages', 'dsh-companion-compact'),
  path.join(root, 'packages', 'dsh-workfish-compact'),
]

// Ensure generated lib/ is synced before packing
execFileSync(process.execPath, [path.join(root, 'scripts', 'sync-core.mjs')], {
  cwd: root,
  stdio: 'inherit',
})

fs.rmSync(distDir, { recursive: true, force: true })
fs.mkdirSync(distDir, { recursive: true })

const checksumLines = []

for (const dir of pkgDirs) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  console.log(`\n==> Packing runtime tarball: ${pkg.name}@${pkg.version}`)
  execFileSync('npm', ['pack', '--pack-destination', distDir], { cwd: dir, stdio: 'inherit' })

  const tarball = `${pkg.name}-${pkg.version}.tgz`
  const fullPath = path.join(distDir, tarball)
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex')
  checksumLines.push(`${sha256}  ${tarball}`)
}

// Build clean source archive (tracked files via git archive, zero dist/ or .git)
const srcZipName = `dsh-compact-plugins-v${rootPkg.version}-src.zip`
const srcZipPath = path.join(distDir, srcZipName)
try {
  execFileSync(
    'git',
    ['archive', '--format=zip', `--prefix=dsh-compact-plugins-v${rootPkg.version}/`, '-o', srcZipPath, 'HEAD'],
    { cwd: root, stdio: 'inherit' }
  )
  const zipSha = crypto.createHash('sha256').update(fs.readFileSync(srcZipPath)).digest('hex')
  checksumLines.push(`${zipSha}  ${srcZipName}`)
} catch (err) {
  console.warn(`[pack-all] git archive zip skipped: ${err.message}`)
}

fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8')
console.log('\n==> Release artifacts ready in dist/:')
for (const line of checksumLines) {
  console.log(`  ${line}`)
}
