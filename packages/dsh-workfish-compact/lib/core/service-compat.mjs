/**
 * Cordis 4.2.1+ 安全服务读取辅助函数。
 * 优先走 `ctx.get(name)`（无需声明 inject 即可安全读取已激活服务），
 * 未命中时在 try/catch 内回退属性读取，避免触发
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
