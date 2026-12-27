/**
 * phone-skills-cleaner.mjs —— 精细剥离历史 runtime-context 快照中沉积的 dsh-go:phone-skills
 *
 * 严格遵循 v3.3/v3.6 宿主契约：
 * 1. 绝不碰最新 1 条 retained runtime-context 快照（防止 dsh-agent-loop RuntimeContextProjection 重投影）；
 * 2. 同步更新 source.sections 与 content 正文（保留同条消息里的 fish:time / fish:cue / working-directory 等）；
 * 3. 前置同步写 compaction/prune 影子计费事件，替换载体保持 user/message。
 */

import { randomUUID } from 'node:crypto'
import { getActiveSurfaceEvents } from './event-model.mjs'
import { isRuntimeContextEvent } from './rules.mjs'

const PHONE_SKILLS_SECTION = 'dsh-go:phone-skills'
const INTRO_SUPERSEDING =
  'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
const INTRO_INITIAL = 'The following information describes your current session:'

export function renderRuntimeContextText(sections, origText = '') {
  const intro = String(origText || '').includes('It replaces earlier versions of this context')
    ? INTRO_SUPERSEDING
    : INTRO_INITIAL
  const body = sections
    .map((section) => String(section?.text ?? ''))
    .join('\n\n')
    .replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`)
  return `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
}

/**
 * 扫描 activeSurface 中所有历史 runtime-context 快照，精准剔除 dsh-go:phone-skills 段。
 * 强制避开最后 1 条（最新 retained 快照）！
 */
export function planPhoneSkillsStrip(events = []) {
  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  const activeSurface = getActiveSurfaceEvents(sorted)

  const rcIndices = []
  for (let i = 0; i < activeSurface.length; i += 1) {
    if (isRuntimeContextEvent(activeSurface[i])) rcIndices.push(i)
  }
  // 没有历史快照（<=1 条），绝不触碰唯一/最新 retained 快照
  if (rcIndices.length <= 1) return []

  const candidates = []
  for (let k = 0; k < rcIndices.length - 1; k += 1) {
    const ev = activeSurface[rcIndices[k]]
    const msg = ev?.data
    if (!msg || typeof msg !== 'object') continue
    const source = msg.source
    const sections = source?.sections
    if (!Array.isArray(sections)) continue
    const hasPhoneSkills = sections.some(
      (s) => s && s.name === PHONE_SKILLS_SECTION && String(s.text || '').length > 0
    )
    if (!hasPhoneSkills) continue

    const nextSections = sections.filter((s) => s && s.name !== PHONE_SKILLS_SECTION)
    if (nextSections.length === 0) continue

    const origText = Array.isArray(msg.content)
      ? msg.content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n')
      : ''
    const nextText = renderRuntimeContextText(nextSections, origText)
    const origChars = origText.length
    const savedChars = Math.max(0, origChars - nextText.length)
    if (savedChars <= 0) continue

    const nextMessage = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: nextText }],
      source: {
        ...source,
        kind: 'runtime-context',
        form: source.form || 'snapshot',
        sections: nextSections,
      },
    }

    candidates.push({
      kind: 'phone-skills-strip',
      eventType: 'user/message',
      targetSeq: ev.seq,
      origSeq: ev.seq,
      origChars,
      nextChars: nextText.length,
      savedChars,
      event: ev,
      originalMessage: msg,
      nextMessage,
      nextData: nextMessage,
      keptSectionNames: nextSections.map((s) => s.name),
    })
  }

  return candidates
}
