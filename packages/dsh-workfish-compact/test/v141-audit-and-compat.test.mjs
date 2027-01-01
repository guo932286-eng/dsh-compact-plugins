import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { resolveSummaryConfigPriority } from '../lib/contracts/config-normalize.mjs'
import { appendPricedSurfaceReplace, isNativeBatchCapableSession } from '../lib/application/runtime.mjs'
import { createConfigToolDefinition } from '../lib/application/plugin-factory.mjs'
import { TOMBSTONE_SOURCE_KIND } from '../lib/core/rules.mjs'

function assertLosslessJson(value, p = 'root') {
  assert.notEqual(value, undefined, `${p} must not be undefined`)
  if (typeof value === 'number') assert.equal(Number.isFinite(value), true, `${p} must be finite`)
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertLosslessJson(v, `${p}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(v, undefined, `${p}.${k} must not be undefined`)
    assertLosslessJson(v, `${p}.${k}`)
  }
}

test('v1.4.1 workfish: DSH 0.2.2-rc.1 降级写入 & 工具返回值 lossless JSON + compactProfile 保留', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wf-v141-'))
  const dshHome = path.join(tmp, '.dsh')
  const configPath = path.join(dshHome, 'workfish-compact', 'config.json')
  try {
    const prio = resolveSummaryConfigPriority({})
    assert.equal(prio.compactProfile, 'hybrid')
    assertLosslessJson(prio, 'workfish.summaryPriority')

    const tool = createConfigToolDefinition({ ctx: {}, configPath, dshHome })
    const execCtx = {
      agent: {
        session: {
          header: { id: 'session-wf-lossless', cwd: tmp },
          snapshotEvents: () => [],
        },
      },
    }
    for (const args of [{ action: 'status' }, { action: 'self_check' }, { action: 'set', compactProfile: 'work' }]) {
      const res = await tool.execute(args, execCtx)
      assert.equal(res.ok, true)
      assertLosslessJson(res, `workfish.${args.action}`)
    }

    const calls = []
    let seq = 5
    const ev1 = { seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '旧消息' }], source: { kind: 'user' } } }
    const session022 = {
      id: 'session-wf-022',
      surface: { nodes: [1] },
      eventAt: (s) => (s === 1 ? ev1 : null),
      append(type, data, opts) {
        calls.push(type)
        if (Array.isArray(type)) throw new TypeError('session.append only accepts known core event types')
        return { seq: ++seq }
      },
    }
    assert.equal(isNativeBatchCapableSession(session022), true)
    const res = await appendPricedSurfaceReplace({}, session022, session022.id, {
      eventType: 'user/message',
      msgData: { id: 't1', role: 'user', content: [{ type: 'text', text: '[短期记忆摘要 seq 1-1]' }], source: { kind: TOMBSTONE_SOURCE_KIND } },
      wireEvent: { type: 'user/message', id: 't1' },
      replaceOpts: { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] },
    })
    assert.equal(res.appended, true)
    assert.equal(res.fallbackFromBatch, true)
    assert.equal(isNativeBatchCapableSession(session022), false)
    assert.equal(calls.length, 2)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
