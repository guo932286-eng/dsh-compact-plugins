import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const distDir = path.join(root, 'dist')
const pkgDirs = [
  path.join(root, 'packages', 'dsh-companion-compact'),
  path.join(root, 'packages', 'dsh-workfish-compact'),
]

fs.rmSync(distDir, { recursive: true, force: true })
fs.mkdirSync(distDir, { recursive: true })

const checksumLines = []

for (const dir of pkgDirs) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  console.log(`\n==> Testing ${pkg.name}@${pkg.version}`)
  execFileSync(
    process.execPath,
    ['--test', 'test/compact.test.mjs', 'test/memu-coordination.test.mjs', 'test/curation-and-watermark.test.mjs'],
    { cwd: dir, stdio: 'inherit' }
  )

  console.log(`==> Packing ${pkg.name}@${pkg.version}`)
  execFileSync('npm', ['pack', '--pack-destination', distDir], { cwd: dir, stdio: 'inherit' })

  const tarball = `${pkg.name}-${pkg.version}.tgz`
  const fullPath = path.join(distDir, tarball)
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex')
  checksumLines.push(`${sha256}  ${tarball}`)
}

fs.writeFileSync(path.join(distDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8')
console.log('\n==> Release artifacts ready in dist/:')
for (const line of checksumLines) {
  console.log(`  ${line}`)
}
