import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CONFIG } from '../lib/storage/config.mjs'
import { PRESET } from '../lib/contracts/preset.mjs'
import {
  RESTRICTED_TOOL_CONFIG_KEYS,
  SETTINGS_SCHEMA,
  buildConfigPatchFromSchema,
  checkConfigSchemaAlignment,
} from '../lib/contracts/settings-schema.mjs'
import { redactSensitiveText } from '../lib/core/redact.mjs'
import { WEB_ROUTE_POLICY, matchRoutePolicy, routes, API_PREFIX } from '../lib/web-api.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

test('M2-1: settings-schema 单一真源与 DEFAULT_CONFIG 100% 对齐', () => {
  const align = checkConfigSchemaAlignment(DEFAULT_CONFIG, {
    supportProfiles: PRESET.supportProfiles,
  })
  assert.deepEqual(align.missingInConfig, [])
  assert.deepEqual(align.extraInConfig, [])
  assert.equal(align.ok, true)

  // 工具越权受限白名单必须包含关键敏感项
  for (const key of ['targetMode', 'summaryPrompt', 'summarizationProvider', 'summarizationModel', 'ignoreSourceKinds', 'coldArchiveDir']) {
    assert.ok(RESTRICTED_TOOL_CONFIG_KEYS.includes(key), `missing restricted key ${key}`)
  }

  // buildConfigPatchFromSchema 遵循 profileOnly 隔离
  const patch = buildConfigPatchFromSchema(
    {
      enabled: false,
      thresholdChars: '45000',
      compactProfile: 'work',
      observationMaskingEnabled: true,
      ignoreSourceKinds: 'a, b，c',
    },
    { supportProfiles: PRESET.supportProfiles }
  )
  assert.equal(patch.enabled, false)
  assert.equal(patch.thresholdChars, 45000)
  assert.equal(patch.observationMaskingEnabled, true)
  assert.deepEqual(patch.ignoreSourceKinds, ['a', 'b', 'c'])
  if (PRESET.supportProfiles) {
    assert.equal(patch.compactProfile, 'work')
  } else {
    assert.equal(patch.compactProfile, undefined)
  }
  assert.ok(Object.keys(SETTINGS_SCHEMA).length >= 40)
})

test('M2-2: WEB_ROUTE_POLICY 声明式策略 100% 覆盖全部 24 条路由且未登记路径 fail-closed', () => {
  assert.equal(WEB_ROUTE_POLICY.length, 24)
  assert.equal(routes.length, 24)
  for (const r of routes) {
    const samplePath = r.pattern
      .source
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\\\//g, '/')
    const policy = matchRoutePolicy(r.method, samplePath)
    assert.ok(policy, `route ${r.method} ${samplePath} must be covered by WEB_ROUTE_POLICY`)
    assert.equal(policy.access, r.method === 'GET' ? 'read' : 'write')
  }
  assert.equal(matchRoutePolicy('GET', '/unregistered-secret'), null)
  assert.equal(matchRoutePolicy('DELETE', '/config'), null)
  assert.equal(API_PREFIX, PRESET.apiPrefix)
})

test('M2-3: redactSensitiveText 在 >250KB 超长文本下分块防 ReDoS 且准确脱敏', () => {
  const filler = `${'a'.repeat(120)}\n`.repeat(2200)
  const payload = `${filler}Authorization: Bearer secret_token_1234567890\n${filler}sk-abcdef1234567890\n`
  assert.ok(payload.length > 250_000)
  const t0 = Date.now()
  const out = redactSensitiveText(payload)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 500, `redact took too long: ${elapsed}ms`)
  assert.equal(out.includes('secret_token_1234567890'), false)
  assert.equal(out.includes('sk-abcdef1234567890'), false)
  assert.ok(out.includes('[REDACTED]'))
})

test('M2-4: 模块化构建的 client.js 通过 __ModuleLoader__ 加载且含 React 18/19 inertProps 与 CommaListInput', () => {
  const clientCode = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8')
  assert.equal(clientCode.includes('scale('), false, 'UI must avoid first-frame scale() animations')

  const testReactVersions = [
    { version: '18.3.1', expectInert: '' },
    { version: '19.1.0', expectInert: true },
  ]
  for (const { version, expectInert } of testReactVersions) {
    let loadedMod = null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(def) {
            loadedMod = def.factory((name) => {
              if (name === 'react') {
                return {
                  version,
                  createElement: (type, props, children) => ({ type, props, children }),
                  useCallback: (fn) => fn,
                  useEffect: () => {},
                  useMemo: (fn) => fn(),
                  useRef: (v) => ({ current: v }),
                  useState: (v) => [v, () => {}],
                }
              }
              return {}
            })
          },
        },
      },
      document: { head: null, getElementById: () => null },
      console,
    }
    vm.runInNewContext(clientCode, sandbox)
    assert.ok(loadedMod, 'client.js failed to register module')
    assert.equal(loadedMod.sectionId, PRESET.ui.ns)
    assert.equal(loadedMod.order, PRESET.ui.order)
    assert.equal(typeof loadedMod[PRESET.ui.sectionName], 'function')
    assert.equal(typeof loadedMod.CommaListInput, 'function')
    assert.deepEqual({ ...loadedMod.inertProps(true) }, { inert: expectInert })
    assert.deepEqual({ ...loadedMod.inertProps(false) }, {})
  }
})
