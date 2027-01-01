/**
 * DSH 0.2.x / 0.3.x / 0.4.x 集中式宿主能力探测与安全边界辅助。
 * 严格遵循公开方法/事件形状探测原则，不在业务模块比较宿主版本号字符串。
 */

const FORBIDDEN_IDENTIFIER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Cordis 4.2.1+ 安全服务读取辅助函数。
 * 优先走无需声明 inject 即可安全读取已激活服务的 `ctx.get(name)`，
 * 未命中时在 try/catch 内回退属性读取，彻底杜绝
 * `Error: cannot get property "<name>" without inject`。
 */
export function safeGetService(ctx, name) {
  if (!ctx || typeof ctx !== 'object' || !name) return null
  if (typeof ctx.get === 'function') {
    try {
      const svc = ctx.get(name)
      if (svc !== undefined && svc !== null) return svc
    } catch {
      // ignore
    }
  }
  try {
    return ctx[name] ?? null
  } catch {
    return null
  }
}

/**
 * 递归剥离对象上值为 `undefined` 的属性，并将非有限数字规整为 `null`，
 * 确保工具返回值 100% 满足 DSH 宿主严格的「无损 JSON（lossless JSON）」校验。
 */
export function sanitizeLosslessJson(value, seen = null) {
  if (value === undefined) return null
  if (value === null) return null
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') return Number.isFinite(value) ? value : null
  if (t === 'bigint') return Number(value)
  if (t !== 'object') return String(value)
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null
  }
  const visited = seen || new WeakSet()
  if (visited.has(value)) return null
  visited.add(value)
  try {
    if (Array.isArray(value)) {
      const out = []
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i]
        out.push(item === undefined ? null : sanitizeLosslessJson(item, visited))
      }
      return out
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = sanitizeLosslessJson(v, visited)
    }
    return out
  } finally {
    visited.delete(value)
  }
}

const HOST_TIMER_SERVICES = Object.freeze(['std:timer', 'timer'])

/**
 * 兼容 DSH 0.4 (`std:timer`) 与 DSH 0.3 (`timer`) 宿主定时器服务解析。
 */
export function resolveTimerService(ctx) {
  for (const name of HOST_TIMER_SERVICES) {
    const svc = safeGetService(ctx, name)
    if (svc && (typeof svc.setInterval === 'function' || typeof svc.interval === 'function')) {
      return { name, service: svc }
    }
  }
  return null
}

function registerDisposeHook(scope, dispose) {
  if (typeof dispose !== 'function') return
  if (typeof scope?.effect === 'function') {
    scope.effect(() => dispose)
  } else if (typeof scope?.on === 'function') {
    scope.on('dispose', dispose)
  }
}

/**
 * 兼容 DSH 0.4 (`std:timer` 子注入 / `interval`)、DSH 0.3 (`timer` / `setInterval`)
 * 与无托管 timer 时的 raw `setInterval().unref()` 兜底；保证永不阻塞插件激活且卸载零泄漏。
 */
export function bindHostInterval(ctx, fn, intervalMs) {
  const startOnService = (scope, svc) => {
    const registrar =
      typeof svc?.setInterval === 'function'
        ? (cb, ms) => svc.setInterval(cb, ms)
        : typeof svc?.interval === 'function'
          ? (cb, ms) => svc.interval(cb, ms)
          : null
    if (!registrar) return false
    const stopTimer = registrar(fn, intervalMs)
    if (typeof stopTimer === 'function') {
      registerDisposeHook(scope, stopTimer)
    }
    return true
  }

  const direct = resolveTimerService(ctx)
  if (direct && startOnService(ctx, direct.service)) {
    return
  }

  if (typeof ctx?.inject === 'function') {
    let activeEntry = null
    let disposed = false
    let fallbackStop = null
    const entries = []
    const disposeEntry = (entry) => {
      const fiber = entry?.fiber
      if (!entry) return
      entry.fiber = null
      if (!fiber || typeof fiber.dispose !== 'function') return
      try {
        Promise.resolve(fiber.dispose()).catch(() => {})
      } catch {
        // ignore
      }
    }
    const stopFallback = () => {
      if (typeof fallbackStop === 'function') {
        const stop = fallbackStop
        fallbackStop = null
        try {
          stop()
        } catch {
          // ignore
        }
      }
    }
    for (const svcName of HOST_TIMER_SERVICES) {
      const entry = { fiber: null }
      entries.push(entry)
      try {
        entry.fiber = ctx.inject([svcName], (scope) => {
          if (disposed || activeEntry) return
          const svc = safeGetService(scope, svcName)
          if (!svc) return
          if (!startOnService(scope, svc)) return
          activeEntry = entry
          stopFallback()
          for (const other of entries) {
            if (other !== entry) disposeEntry(other)
          }
          registerDisposeHook(scope, () => {
            if (activeEntry === entry) activeEntry = null
          })
        })
      } catch {
        // ignore
      }
      if (activeEntry) {
        if (activeEntry !== entry) disposeEntry(entry)
        break
      }
    }
    registerDisposeHook(ctx, () => {
      disposed = true
      stopFallback()
      for (const entry of entries) disposeEntry(entry)
    })
    if (activeEntry) return
    // 若同步阶段尚未挂载 std:timer / timer（如异步激活或 0.2.x），保留 raw 兜底并在 std:timer 到达时自动接管
    const timer = setInterval(fn, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    fallbackStop = () => clearInterval(timer)
    return
  }

  const timer = setInterval(fn, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  registerDisposeHook(ctx, () => clearInterval(timer))
}

/**
 * 校验动态对象键或标识符，拦截原型链污染关键键及控制字符。
 */
export function isSafeIdentifier(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 256) return false
  if (FORBIDDEN_IDENTIFIER_KEYS.has(trimmed)) return false
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

/**
 * 无 scope 获取全局工具注册定义：
 * - DSH 0.4.x+: tools.getRegistration(name)
 * - DSH 0.3.x:  tools.registered(name)
 */
export function resolveUnscopedTool(toolsService, toolName) {
  if (!toolsService || typeof toolName !== 'string' || !toolName.trim()) return null
  try {
    if (typeof toolsService.getRegistration === 'function') {
      return toolsService.getRegistration(toolName) ?? null
    }
    if (typeof toolsService.registered === 'function') {
      return toolsService.registered(toolName) ?? null
    }
  } catch {
    return null
  }
  return null
}

/**
 * 将 DSH 0.3.x `agent/request-error` 与 DSH 0.4.x `agent/request-finish` 归一为统一失败载荷。
 * 当 `agent/request-finish` 为正常完成（stop / tool-calls / length 等）时返回 null，绝不误触发错误恢复。
 */
export function normalizeRequestFailurePayload(eventName, payload) {
  if (!payload || typeof payload !== 'object') return null
  if (eventName === 'agent/request-finish') {
    const kind = payload?.reason?.kind
    if (kind !== 'error' && kind !== 'aborted') return null
    return {
      eventName,
      agent: payload.agent ?? null,
      turn: payload.turn,
      step: payload.step,
      attemptId: payload.attemptId,
      provider: payload.config?.provider ?? payload.provider,
      failure: payload.reason?.failure ?? null,
      reasonKind: kind,
      retryPolicy: payload.retryPolicy,
      signal: payload.signal,
      raw: payload,
    }
  }
  return {
    eventName,
    agent: payload.agent ?? null,
    turn: payload.turn,
    step: payload.step,
    attemptId: payload.attemptId,
    provider: payload.provider ?? payload.config?.provider,
    failure: payload.failure ?? null,
    reasonKind: 'error',
    retryPolicy: payload.retryPolicy,
    signal: payload.signal,
    raw: payload,
  }
}

/**
 * 双栈监听 Agent 请求失败事件（0.3.x `agent/request-error` + 0.4.x `agent/request-finish`）。
 * 内置 WeakSet 对象引用去重与 128 容量 attemptId 去重，返回单一 dispose 释放全部监听。
 */
export function onAgentRequestFailure(ctx, handler, listenOptions) {
  if (!ctx || typeof ctx.on !== 'function' || typeof handler !== 'function') {
    return () => {}
  }
  const seenPayloads = new WeakSet()
  const recentAttemptIds = new Set()
  const offs = []

  const rememberAttempt = (id) => {
    if (!id) return false
    if (recentAttemptIds.has(id)) return true
    recentAttemptIds.add(id)
    if (recentAttemptIds.size > 128) {
      const first = recentAttemptIds.values().next().value
      recentAttemptIds.delete(first)
    }
    return false
  }

  for (const eventName of ['agent/request-error', 'agent/request-finish']) {
    try {
      const fn = async (payload, next) => {
        const invokeNext = () => (typeof next === 'function' ? next() : undefined)
        const norm = normalizeRequestFailurePayload(eventName, payload)
        if (!norm) return invokeNext()
        if (payload && typeof payload === 'object') {
          if (seenPayloads.has(payload)) return invokeNext()
          seenPayloads.add(payload)
        }
        if (norm.attemptId && rememberAttempt(norm.attemptId)) {
          return invokeNext()
        }
        return handler(norm, invokeNext)
      }
      const off =
        listenOptions !== undefined ? ctx.on(eventName, fn, listenOptions) : ctx.on(eventName, fn)
      if (typeof off === 'function') offs.push(off)
    } catch {
      // fail-open
    }
  }

  return () => {
    while (offs.length > 0) {
      const off = offs.pop()
      try {
        off()
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 有界 LRU Map 写入：刷新最近活跃顺序，并在超出上限时淘汰最老条目。
 */
export function rememberBoundedEntry(map, key, value, maxSize = 64) {
  if (!(map instanceof Map) || !key) return
  const cap = Number.isFinite(maxSize) && maxSize >= 1 ? Math.floor(maxSize) : 64
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > cap) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}
