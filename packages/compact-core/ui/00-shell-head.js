;(function boot() {
  const UI_PRESET = /*__COMPACT_UI_PRESET__*/ {
    ns: 'dsh-workfish-compact',
    apiPrefix: '/workfish-compact/api',
    styleId: 'dsh-workfish-compact-style',
    dismissKey: 'dwc_dismissed_update_ver',
    sectionName: 'WorkfishCompactSection',
    sectionLabel: '工具鱼记忆压缩',
    order: 13,
    title: '工具鱼记忆压缩 · 干活+陪伴双轨工作台',
    subtitle:
      '同时兼顾日常原话与工程干活：提取工具改动/报错精华、折后自动补齐漏掉的改动文件锚点、支持按 seq/关键词只读回查原话与旧摘要二级合拢。',
    manualInstallCmd: 'dsh plugin --profile web add ./dsh-workfish-compact-<版本>.tgz',
    defaultThresholdChars: 70000,
    supportProfiles: true,
  }
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: UI_PRESET.ns,
    factory: (require) => {
      const module = { exports: {} }
      const exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      const React = require('react')
      const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = React

      const NS = UI_PRESET.ns
      const API = UI_PRESET.apiPrefix
      const STYLE_ID = UI_PRESET.styleId
      const SUPPORT_PROFILES = Boolean(UI_PRESET.supportProfiles)

      const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
      const rangeKey = (r) => r.startSeq + '-' + r.endSeq

