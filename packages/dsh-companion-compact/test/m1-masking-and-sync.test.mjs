import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_CONFIG } from '../lib/storage/config.mjs'
import { PRESET } from '../lib/contracts/preset.mjs'
import { planObservationMasking, MASK_MARKER_PREFIX } from '../lib/core/observation-masking.mjs'
import { planPhoneSkillsStrip } from '../lib/core/phone-skills-cleaner.mjs'
import { runObservationMaskAndCleanForSession } from '../lib/application/runtime.mjs'

function makeRcEvent(seq, withPhoneSkills = true) {
  const sections = [
    { name: 'fish:time', text: '现在是白天' },
    ...(withPhoneSkills ? [{ name: 'dsh-go:phone-skills', text: '长手机技能说明'.repeat(150) }] : []),
  ]
  return {
    seq,
    type: 'user/message',
    surfaceOp: { op: 'append' },
    data: {
      id: `rc-${seq}`,
      role: 'user',
      content: [{ type: 'text', text: `<system-reminder>\n${sections.map((s) => s.text).join('\n\n')}\n</system-reminder>` }],
      source: { kind: 'runtime-context', form: 'snapshot', sections },
    },
  }
}

test('M1-1: 预设差异隔离（companion vs workfish 默认值与工具名精确分离）', () => {
  if (PRESET.variant === 'companion') {
    assert.equal(DEFAULT_CONFIG.thresholdChars, 60000)
    assert.equal(DEFAULT_CONFIG.observationMaskingEnabled, false)
    assert.equal(DEFAULT_CONFIG.phoneSkillsStripEnabled, true)
    assert.equal(PRESET.toolName, 'companion_compact_config')
    assert.equal(PRESET.supportProfiles, false)
  } else {
    assert.equal(DEFAULT_CONFIG.thresholdChars, 70000)
    assert.equal(DEFAULT_CONFIG.observationMaskingEnabled, true)
    assert.equal(DEFAULT_CONFIG.phoneSkillsStripEnabled, true)
    assert.equal(PRESET.toolName, 'workfish_compact_config')
    assert.equal(PRESET.supportProfiles, true)
  }
})

test('M1-2: 历史 runtime-context phone-skills 精细剥离（绝不碰最新 1 条 retained 快照）', () => {
  const events = [
    makeRcEvent(1, true),
    { seq: 2, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '你好' } },
    makeRcEvent(3, true),
  ]
  const plan = planPhoneSkillsStrip(events)
  assert.equal(plan.length, 1)
  assert.equal(plan[0].targetSeq, 1)
  assert.deepEqual(plan[0].keptSectionNames, ['fish:time'])
  assert.equal(plan[0].nextMessage.source.sections.some((s) => s.name === 'dsh-go:phone-skills'), false)
})

test('M1-3: 0-Token 观察遮蔽严格遵守 open turn 红线，且前置写入 compaction/prune', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-mask-'))
  try {
    const bigToolOut = '这是一段超长工具输出结果，用来验证观察遮蔽是否按最小字数触发。'.repeat(80)
    const baseEvents = [
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '帮我查个文档' } },
      {
        seq: 3,
        type: 'assistant/message',
        surfaceOp: { op: 'append' },
        data: { content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"path":"/tmp/a.txt"}' }] },
      },
      {
        seq: 4,
        type: 'tool/result',
        surfaceOp: { op: 'append' },
        data: { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: bigToolOut }] },
      },
      { seq: 5, type: 'turn/end' },
      { seq: 6, type: 'turn/start' },
      { seq: 7, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '继续下一轮' } },
      { seq: 8, type: 'turn/end' },
    ]

    // 1) planObservationMasking 命中 seq 4 且提示词指向当前包工具名
    const maskPlan = planObservationMasking(baseEvents, { keepRecentTurns: 1, observationMaskMinChars: 500 })
    assert.equal(maskPlan.length, 1)
    assert.equal(maskPlan[0].targetSeq, 4)
    assert.ok(maskPlan[0].nextData.content[0].text.includes(MASK_MARKER_PREFIX))
    assert.ok(maskPlan[0].nextData.content[0].text.includes(PRESET.toolName))

    // 2) turn===null（非 open turn）严禁写 tool/result replace
    const cfgPath = path.join(tmp, 'config.json')
    fs.writeFileSync(cfgPath, JSON.stringify({ observationMaskingEnabled: true, phoneSkillsStripEnabled: false, keepRecentTurns: 1 }), 'utf8')
    const writtenClosed = []
    const resClosed = await runObservationMaskAndCleanForSession(
      {},
      { id: 'sess_mask_1', snapshotEvents: () => baseEvents },
      {
        dshHome: tmp,
        configPath: cfgPath,
        appendEvent: async (_s, ev) => writtenClosed.push(ev),
      }
    )
    assert.equal(resClosed.executed, false)
    assert.equal(resClosed.reason, 'outside_open_turn')
    assert.equal(writtenClosed.length, 0)

    // 3) open turn 内（末条为 turn/start 未结束）合法写入 compaction/prune + tool/result replace
    const openEvents = [...baseEvents, { seq: 9, type: 'turn/start' }]
    const writtenOpen = []
    const resOpen = await runObservationMaskAndCleanForSession(
      {},
      { id: 'sess_mask_1', snapshotEvents: () => openEvents },
      {
        dshHome: tmp,
        configPath: cfgPath,
        appendEvent: async (_s, ev) => writtenOpen.push(ev),
      }
    )
    assert.equal(resOpen.executed, true)
    assert.equal(resOpen.maskedCount, 1)
    assert.equal(writtenOpen.length, 2)
    assert.equal(writtenOpen[0].type, 'compaction/prune')
    assert.equal(writtenOpen[1].type, 'tool/result')
    assert.deepEqual(writtenOpen[1].surfaceOp, { op: 'replace', startSeq: 4, endSeq: 4 })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
