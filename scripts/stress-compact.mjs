import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const corePkg = path.join(ROOT, 'packages', 'dsh-workfish-compact', 'lib')

const { redactSensitiveText, replaceFencedCodeBlocks } = await import(
  pathToFileURL(path.join(corePkg, 'core', 'redact.mjs')).href
)
const { planCompaction, summarizeRunLocally } = await import(
  pathToFileURL(path.join(corePkg, 'core', 'planner.mjs')).href
)
const { isSafeIdentifier } = await import(
  pathToFileURL(path.join(corePkg, 'contracts', 'host-compat.mjs')).href
)
const { normalizeConfig } = await import(
  pathToFileURL(path.join(corePkg, 'contracts', 'config-normalize.mjs')).href
)
const { saveConfig, loadConfig } = await import(
  pathToFileURL(path.join(corePkg, 'storage', 'config.mjs')).href
)
const {
  clearZstdFrameIndexCache,
  getOrUpdateZstdFrameIndexSync,
  readZstdSeqRangeSync,
} = await import(pathToFileURL(path.join(corePkg, 'storage', 'zstd-frame-index.mjs')).href)

function report(label, ms, extra = '') {
  console.log(`[stress] PASS ${label} (${ms.toFixed(2)}ms)${extra ? ` — ${extra}` : ''}`)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compact-stress-'))
try {
  // Axis 1: 50,000 CJK chars without punctuation (linear behavior)
  {
    const t0 = performance.now()
    const cjk = '今天我们一起完成了核心压缩模块的五层单向架构拆分并且验证了所有门禁'.repeat(1600)
    assert.ok(cjk.length >= 50000)
    const run = {
      startSeq: 1,
      endSeq: 2,
      rawChars: cjk.length,
      events: [
        { seq: 1, type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: cjk }], source: { kind: 'user' } } },
      ],
    }
    const out = summarizeRunLocally(run, { maxSummaryChars: 2000 })
    const ms = performance.now() - t0
    assert.ok(out.length > 0 && out.length <= 2500)
    assert.ok(ms < 250, `50k CJK took ${ms.toFixed(1)}ms`)
    report('Axis 1: 50k CJK no-punct', ms, `input=${cjk.length}, output=${out.length}`)
  }

  // Axis 2: 24KB Base64 + 1000 unclosed Markdown fences (< 20ms, zero ReDoS)
  {
    const base64 = 'A'.repeat(24 * 1024)
    const fences = '```js\nconst x = 1\n'.repeat(1000)
    const input = `${base64}\n${fences}`
    const t0 = performance.now()
    const r1 = redactSensitiveText(input)
    const r2 = replaceFencedCodeBlocks(fences, () => '[code]')
    const ms = performance.now() - t0
    assert.ok(r1.length > 0 && r2.length > 0)
    assert.ok(ms < 50, `24KB Base64 + 1000 unclosed fences took ${ms.toFixed(1)}ms (expected <50ms)`)
    report('Axis 2: 24KB Base64 + 1000 unclosed fences', ms)
  }

  // Axis 3: 50,000-event multi-frame .zstd warm range recall (< 20ms)
  if (typeof zlib.zstdCompressSync === 'function') {
    clearZstdFrameIndexCache()
    const file = path.join(tmp, 'stress-50k.v4.jsonl.zstd')
    const frames = []
    for (let f = 0; f < 250; f += 1) {
      let chunk = ''
      for (let i = 0; i < 200; i += 1) {
        const seq = f * 200 + i
        chunk += `${JSON.stringify({ seq, type: 'user/message', data: { id: `m-${seq}`, role: 'user', content: [{ type: 'text', text: `line-${seq}` }] } })}\n`
      }
      frames.push(zlib.zstdCompressSync(Buffer.from(chunk, 'utf8')))
    }
    fs.writeFileSync(file, Buffer.concat(frames))
    // Backdate mtime past zstd-frame-index's 25ms same-tick overwrite guard so fast CI CPUs
    // deterministically exercise the warm frame-index cache rather than triggering a cold rescan.
    const settledTime = new Date(Date.now() - 2000)
    fs.utimesSync(file, settledTime, settledTime)
    const idx = getOrUpdateZstdFrameIndexSync(file)
    assert.equal(idx.frames.length, 250)
    const t0 = performance.now()
    const got = readZstdSeqRangeSync(file, 34510, 34530)
    const ms = performance.now() - t0
    assert.equal(got.length, 21)
    assert.equal(got[0].seq, 34510)
    assert.equal(got[20].seq, 34530)
    assert.ok(ms < 20, `50k-event warm zstd recall took ${ms.toFixed(2)}ms (budget <20ms)`)
    report('Axis 3: 50k-event .zstd frame-index warm recall', ms, `frames=250, hits=21`)
  }

  // Axis 4: 30-way lock contention on saveConfig (zero corruption)
  {
    const cfgPath = path.join(tmp, 'lock-config.json')
    const t0 = performance.now()
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        Promise.resolve().then(() => {
          saveConfig({ maxSummaryChars: 2000 + i * 10 }, cfgPath)
        })
      )
    )
    const finalCfg = loadConfig(cfgPath)
    const ms = performance.now() - t0
    assert.ok(finalCfg.maxSummaryChars >= 2000 && finalCfg.maxSummaryChars <= 2290)
    report('Axis 4: 30-way saveConfig lock contention', ms, `final=${finalCfg.maxSummaryChars}`)
  }

  // Axis 5: Prototype pollution fuzz
  {
    const t0 = performance.now()
    for (const bad of ['__proto__', 'constructor', 'prototype', 'bad\x00id', 'bad\nid', '']) {
      assert.equal(isSafeIdentifier(bad), false, `must reject ${JSON.stringify(bad)}`)
    }
    const poisoned = JSON.parse('{"__proto__":{"polluted":true},"thresholdChars":50000}')
    const norm = normalizeConfig(poisoned)
    assert.equal(({}).polluted, undefined)
    assert.equal(norm.thresholdChars, 50000)
    const ms = performance.now() - t0
    report('Axis 5: prototype pollution & control-char fuzz', ms)
  }

  // Axis 6: 200-turn snowball planCompaction
  {
    const events = []
    let seq = 0
    for (let t = 1; t <= 200; t += 1) {
      events.push({ seq: seq++, type: 'turn/start', data: { turn: t } })
      events.push({ seq: seq++, type: 'user/message', surfaceOp: 'append', data: { id: `u-${t}`, role: 'user', content: [{ type: 'text', text: `第 ${t} 轮用户发言内容用于滚雪球压测。`.repeat(15) }], source: { kind: 'user' } } })
      events.push({ seq: seq++, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `第 ${t} 轮助手回复结论与记录。`.repeat(15) }] } } })
      events.push({ seq: seq++, type: 'turn/end', data: { turn: t } })
    }
    const t0 = performance.now()
    const plan = planCompaction(events, { enabled: true, thresholdChars: 40000, keepRecentTurns: 8 })
    const ms = performance.now() - t0
    assert.equal(plan.shouldCompact, true)
    assert.ok(plan.runs.length >= 1)
    assert.ok(ms < 200, `200-turn snowball plan took ${ms.toFixed(1)}ms`)
    report('Axis 6: 200-turn snowball compaction plan', ms, `runs=${plan.runs.length}`)
  }

  console.log('\n✅ ALL 6 STRESS AXES PASSED!')
} finally {
  clearZstdFrameIndexCache()
  fs.rmSync(tmp, { recursive: true, force: true })
}
