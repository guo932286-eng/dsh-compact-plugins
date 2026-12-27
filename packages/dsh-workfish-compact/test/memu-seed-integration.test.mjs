import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { saveConfig } from '../lib/storage/config.mjs'
import {
  attachMemuService,
  createMemuLink,
  MEMU_COORDINATION_PROTOCOL,
  MEMU_COORDINATION_VERSION,
} from '../lib/host/memu-coordination.mjs'
import { runCompactionForSession } from '../lib/application/runtime.mjs'

function resolveInstalledMemuSeedPath() {
  const candidates = [
    process.env.MEMU_SEED_PATH || '',
    process.env.DSH_HOME
      ? path.join(process.env.DSH_HOME, 'dsh-go', 'plugins', 'dsh-memu-memory', 'lib', 'core', 'consolidation', 'seed.js')
      : '',
    path.join(os.homedir(), '.dsh', 'dsh-go', 'plugins', 'dsh-memu-memory', 'lib', 'core', 'consolidation', 'seed.js'),
  ].filter(Boolean)
  return candidates.find((p) => fs.existsSync(p)) || ''
}

test('可选本机集成：验证 consolidationEligible=false 折叠后原始日志仍可被已安装 dsh-memu-memory seed.js 完整读取（未装自动 skip）', async (t) => {
  const seedPath = resolveInstalledMemuSeedPath()
  if (!seedPath) {
    t.skip('未检测到本机安装的 dsh-memu-memory seed.js，跳过可选本机集成验证')
    return
  }
  const seedMod = await import(pathToFileURL(seedPath).href)
  if (typeof seedMod.compactSeedEvents !== 'function') {
    t.skip('已安装的 seed.js 未导出 compactSeedEvents')
    return
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-seed-opt-'))
  try {
    const cfgPath = path.join(tmp, 'config.json')
    saveConfig(
      { enabled: true, thresholdChars: 400, memuEmergencyPercent: 500, keepRecentTurns: 1, minBatchChars: 0, minBatchTurns: 0, useLlm: false },
      cfgPath
    )
    const rawEvents = []
    let seq = 0
    for (let turn = 1; turn <= 4; turn += 1) {
      rawEvents.push({ seq: seq++, type: 'turn/start', time: 1765000000000 + turn * 1000, data: { turn } })
      rawEvents.push({
        seq: seq++,
        type: 'user/message',
        time: 1765000000100 + turn * 1000,
        surfaceOp: 'append',
        data: { id: `u-${turn}`, role: 'user', content: [{ type: 'text', text: `第 ${turn} 轮真实原话：策略B兼容性验证。`.repeat(10) }], source: { kind: 'user' } },
      })
      rawEvents.push({
        seq: seq++,
        type: 'assistant/message',
        time: 1765000000200 + turn * 1000,
        surfaceOp: 'append',
        data: {
          turn,
          step: 1,
          message: { id: `a-${turn}`, role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 轮助手回复。`.repeat(8) }] },
        },
      })
      rawEvents.push({ seq: seq++, type: 'turn/end', time: 1765000000300 + turn * 1000, data: { turn } })
    }

    const link = createMemuLink()
    attachMemuService(link, {
      protocol: MEMU_COORDINATION_PROTOCOL,
      version: MEMU_COORDINATION_VERSION,
      getSessionSyncState: () => ({
        bound: true,
        memoryActive: false,
        consolidationEligible: false,
        checkedThroughSeq: null,
        pendingThroughSeq: null,
        consolidating: { active: false },
      }),
      beginExternalCompaction: () => ({ ok: true, token: 'tok-opt', leaseUntil: Date.now() + 300_000 }),
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    })

    const appended = []
    const res = await runCompactionForSession(
      {},
      { id: 'sess-seed-opt', snapshotEvents: () => rawEvents },
      {
        dshHome: tmp,
        configPath: cfgPath,
        autoTrigger: true,
        forceTargetMatch: true,
        ignoreBatchGate: true,
        memuLink: link,
        appendEvent: async (_s, ev) => appended.push({ ...ev, seq: seq++, data: { id: ev.id, role: 'user', content: ev.content, source: ev.source } }),
      }
    )
    assert.equal(res.executed, true)

    const combined = [...rawEvents, ...appended]
    const seeded = seedMod.compactSeedEvents(combined, { fromSeq: 0, toSeq: seq })
    const seededEvents = Array.isArray(seeded) ? seeded : (seeded?.events || [])
    const humanCount = seededEvents.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user').length
    assert.equal(humanCount, 4, 'MemU seed.js 在 consolidationEligible=false 折叠后仍必须完整读出全部 4 轮真人原话')
    assert.equal(
      seededEvents.some((e) => String(e.data?.source?.kind || '').startsWith('plugin:')),
      false,
      'MemU seed.js 必须过滤掉插件墓碑事件'
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
