import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { validateSafeArchiveDir } from '../lib/storage/file-lock.mjs'
import { redactSensitiveText, replaceFencedCodeBlocks } from '../lib/core/redact.mjs'
import { inspectPackageTarball } from '../lib/host/self-update.mjs'
import {
  applyPendingCurationsForSession,
  queueRewriteSummary,
} from '../lib/host/curation.mjs'
import { PRESET } from '../lib/contracts/preset.mjs'

function makeTarHeader(name, size, typeChar = '0') {
  const buf = Buffer.alloc(512, 0)
  buf.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8')
  buf.write('0000644\0', 100, 8, 'ascii')
  buf.write('0000000\0', 108, 8, 'ascii')
  buf.write('0000000\0', 116, 8, 'ascii')
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  buf.write('00000000000\0', 136, 12, 'ascii')
  buf.fill(0x20, 148, 156)
  buf[156] = typeChar.charCodeAt(0)
  buf.write('ustar\0', 257, 6, 'ascii')
  buf.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += buf[i]
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return buf
}

function makeTgz(entries) {
  const chunks = []
  for (const { name, content = '', type = '0' } of entries) {
    const data = Buffer.from(content, 'utf8')
    chunks.push(makeTarHeader(name, data.length, type))
    if (data.length > 0) {
      chunks.push(data)
      const pad = (512 - (data.length % 512)) % 512
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return zlib.gzipSync(Buffer.concat(chunks))
}

test('M4-Audit-1 (P1): coldArchiveDir 拦截 ~/ 逃逸与未建子目录软链逃逸', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm4-dir-'))
  try {
    const fakeHomeSessions = path.join(os.homedir(), '.dsh-test-sessions-guard')
    assert.equal(
      validateSafeArchiveDir('~/.dsh-test-sessions-guard/sessions', { dshHome: fakeHomeSessions }).ok,
      false
    )
    assert.equal(validateSafeArchiveDir('~/../../../../etc/evil').ok, false)

    // 未建子目录通过软链逃逸至 /etc 必须被祖先 realpath 回溯拦住
    const linkDir = path.join(tmp, 'escape-link')
    fs.symlinkSync('/etc', linkDir)
    const res = validateSafeArchiveDir(path.join(linkDir, 'not-yet-created-subdir'))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'restricted_archive_dir')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M4-Audit-2 (P1): self-update inspectPackageTarball 拦截 .. 路径穿越与软/硬链接', () => {
  const pkgJson = JSON.stringify({ name: PRESET.packageName, version: '0.5.0' })

  // 1) 含 .. 路径穿越必须拒绝
  const tgzTraversal = makeTgz([
    { name: 'package/package.json', content: pkgJson },
    { name: 'package/lib/index.js', content: 'export default {}' },
    { name: 'package/../../etc/evil.txt', content: 'x' },
  ])
  assert.throws(
    () => inspectPackageTarball(tgzTraversal, { packageName: PRESET.packageName }),
    (err) => err?.code === 'UNSAFE_PATH'
  )

  // 2) 含符号链接 (type '2') 必须拒绝
  const tgzSymlink = makeTgz([
    { name: 'package/package.json', content: pkgJson },
    { name: 'package/lib/index.js', content: '', type: '2' },
  ])
  assert.throws(
    () => inspectPackageTarball(tgzSymlink, { packageName: PRESET.packageName }),
    (err) => err?.code === 'UNSAFE_LINK'
  )
})

test('M4-Audit-3 (P1/P2): >200KB 跨界 PEM 私钥与无换行超长 token 不漏泄 + 4000 行未闭合 ``` 线性无 ReDoS', () => {
  // 1) 跨 200KB 边界的多行 PEM 私钥
  const pad = `${'x'.repeat(100)}\n`.repeat(1980) // ~200KB
  const pem = [
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQSECRET11111',
    'SECONDLINEOFSECRETKEY2222222222222222222222222222222222222222',
    '-----END PRIVATE KEY-----',
  ].join('\n')
  const outPem = redactSensitiveText(`${pad}${pem}\ntrailing`)
  assert.equal(outPem.includes('SECRET11111'), false)
  assert.equal(outPem.includes('SECONDLINEOFSECRETKEY222222'), false)
  assert.ok(outPem.includes('[REDACTED_PRIVATE_KEY]'))

  // 2) 超 200KB 无换行单行跨边界 sk- token
  const noNl = `${'a'.repeat(199_990)} sk-supersecretkey1234567890 ${'b'.repeat(20_000)}`
  const outToken = redactSensitiveText(noNl)
  assert.equal(outToken.includes('sk-supersecretkey1234567890'), false)
  assert.ok(outToken.includes('[REDACTED]'))

  // 3) 4000 行未闭合 ``` 必须线性 O(n) 瞬间完成 (<100ms)
  const unclosed = '```js\n'.repeat(4000)
  const t0 = Date.now()
  const outFence = replaceFencedCodeBlocks(unclosed, () => '[CODE]')
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 200, `replaceFencedCodeBlocks too slow: ${elapsed}ms`)
  assert.equal(outFence.length, unclosed.length)
})

test('M4-Audit-4 (P0): curation.mjs 正确识别 beforeWrite 返回对象 { ok: false } 且 recordWrite 传入带 sourceEventSeqs 的 tombstone', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm4-curate-'))
  try {
    const events = [
      { seq: 1, type: 'turn/start' },
      {
        seq: 2,
        type: 'user/message',
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
        data: {
          id: 'tomb-1',
          role: 'user',
          content: [{ type: 'text', text: '[短期记忆摘要 seq 1-2 · local]\n旧摘要正文' }],
          source: { kind: PRESET.tombstoneSourceKind, plugin: PRESET.packageName, origin: 'local' },
        },
      },
      { seq: 3, type: 'turn/end' },
    ]
    const q = queueRewriteSummary(tmp, 'sess_m4', events, { curatePolicy: 'auto' }, {
      targetSeq: 2,
      newText: '更自然的重写摘要内容',
      reason: '修正语气',
    })
    assert.equal(q.ok, true)

    // 1) MemU beforeWrite 返回 { ok: false, reason: 'denied' } 时必须严格拦截，绝不写入
    let appendCalls = 0
    const deniedRes = await applyPendingCurationsForSession({
      session: { snapshotEvents: () => events },
      sessionId: 'sess_m4',
      events,
      config: { curatePolicy: 'auto' },
      curationDir: tmp,
      appendTombstone: async () => {
        appendCalls += 1
        return { appended: true }
      },
      memu: {
        fold: {
          beforeWrite: async () => ({ ok: false, reason: 'lease_denied' }),
          recordWrite: () => {},
        },
      },
    })
    assert.equal(appendCalls, 0)
    assert.equal(deniedRes.rewritesApplied, 0)

    // 2) MemU beforeWrite 返回 { ok: true } 时正常写入，且 recordWrite 必须收到带 sourceEventSeqs=[2] 的 tombstone 对象
    const recorded = []
    const okRes = await applyPendingCurationsForSession({
      session: { snapshotEvents: () => events },
      sessionId: 'sess_m4',
      events,
      config: { curatePolicy: 'auto' },
      curationDir: tmp,
      appendTombstone: async () => {
        appendCalls += 1
        return { appended: true }
      },
      memu: {
        fold: {
          beforeWrite: async () => ({ ok: true }),
          recordWrite: (tomb) => recorded.push(tomb),
        },
      },
    })
    assert.equal(okRes.rewritesApplied, 1)
    assert.equal(recorded.length, 1)
    assert.deepEqual(recorded[0].sourceEventSeqs, [2])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
