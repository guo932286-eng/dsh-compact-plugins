import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

export const GITEE_OWNER = 'guo-yuxuan123456'
export const GITEE_REPO = 'dsh-compact-plugins'
export const GITHUB_OWNER = 'guo932286-eng'
export const GITHUB_REPO = 'dsh-compact-plugins'

export const GITEE_RELEASES_PAGE = `https://gitee.com/${GITEE_OWNER}/${GITEE_REPO}/releases`
export const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`

export const CHECK_TIMEOUT_MS = 12_000
export const PER_SOURCE_TIMEOUT_MS = 25_000
export const DOWNLOAD_BUDGET_MS = 60_000
export const MAX_TARBALL_BYTES = 16 * 1024 * 1024
export const MAX_UNPACKED_BYTES = 32 * 1024 * 1024
export const MAX_CHECKSUM_BYTES = 128 * 1024
export const MAX_REDIRECTS = 5

const ALLOWED_DOWNLOAD_HOSTS = Object.freeze(
  new Set([
    'gitee.com',
    'github.com',
    'api.github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'codeload.github.com',
    'raw.githubusercontent.com',
  ])
)

const EXTRA_GITHUB_ASSET_HOSTS = Object.freeze(
  new Set([
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'codeload.github.com',
    'raw.githubusercontent.com',
  ])
)

function makeCodeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 规范化语义版本号（去掉前导 v，校验合法 semver）。
 */
export function normalizeVersion(raw) {
  const s = String(raw ?? '').trim().replace(/^v/i, '')
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!m) return ''
  return m[4] ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}-${m[4]}` : `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`
}

function parseSemver(raw) {
  const v = normalizeVersion(raw)
  if (!v) return null
  const [core, pre = ''] = v.split('-', 2)
  const parts = core.split('.').map((n) => Number(n))
  return {
    major: parts[0],
    minor: parts[1],
    patch: parts[2],
    pre: pre ? pre.split('.') : [],
  }
}

/**
 * 比较两个版本号：a > b 返回 1，a < b 返回 -1，相等返回 0。
 */
export function compareVersions(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i += 1) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) return Number(x) > Number(y) ? 1 : -1
    if (xNum !== yNum) return xNum ? -1 : 1
    return x > y ? 1 : -1
  }
  return 0
}

/**
 * 校验外部下载链接是否属于硬编码的官方 Releases 域名白名单（防 SSRF / 投毒）。
 */
export function isAllowedReleaseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl ?? '').trim())
    if (u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    if (ALLOWED_DOWNLOAD_HOSTS.has(host)) return true
    if (EXTRA_GITHUB_ASSET_HOSTS.has(host)) return true
    if (host.endsWith('.gitee.com')) return true
    return false
  } catch {
    return false
  }
}

export function buildManualLinks({
  packageName,
  releaseTag = '',
  version = '',
  giteeAssetUrl = '',
  githubAssetUrl = '',
} = {}) {
  const pkg = String(packageName ?? '').trim()
  const tag = String(releaseTag ?? '').trim()
  const ver = normalizeVersion(version)
  const tarballName = pkg && ver ? `${pkg}-${ver}.tgz` : ''
  const encodedTag = tag ? encodeURIComponent(tag) : ''
  const encodedFile = tarballName ? encodeURIComponent(tarballName) : ''

  const giteeTagUrl = encodedTag
    ? `${GITEE_RELEASES_PAGE}/tag/${encodedTag}`
    : GITEE_RELEASES_PAGE
  const githubTagUrl = encodedTag
    ? `${GITHUB_RELEASES_PAGE}/tag/${encodedTag}`
    : GITHUB_RELEASES_PAGE

  const fallbackGiteeDownload =
    encodedTag && encodedFile
      ? `${GITEE_RELEASES_PAGE}/download/${encodedTag}/${encodedFile}`
      : ''
  const fallbackGithubDownload =
    encodedTag && encodedFile
      ? `${GITHUB_RELEASES_PAGE}/download/${encodedTag}/${encodedFile}`
      : ''

  const giteeDownloadUrl = isAllowedReleaseUrl(giteeAssetUrl)
    ? String(giteeAssetUrl).trim()
    : fallbackGiteeDownload
  const githubDownloadUrl = isAllowedReleaseUrl(githubAssetUrl)
    ? String(githubAssetUrl).trim()
    : fallbackGithubDownload

  return {
    giteeReleasesUrl: GITEE_RELEASES_PAGE,
    githubReleasesUrl: GITHUB_RELEASES_PAGE,
    giteeTagUrl,
    githubTagUrl,
    giteeDownloadUrl,
    githubDownloadUrl,
    tarballName,
    manualInstallCmd: tarballName
      ? `dsh plugin --profile web add ./${tarballName}`
      : pkg
        ? `dsh plugin --profile web add ./${pkg}-<版本>.tgz`
        : '',
  }
}

export function readCurrentPackageVersion(moduleUrl) {
  try {
    const file = fileURLToPath(moduleUrl)
    let dir = path.dirname(file)
    for (let i = 0; i < 4; i += 1) {
      const pkgPath = path.join(dir, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''))
        if (parsed?.version) return normalizeVersion(parsed.version) || String(parsed.version).trim()
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // 忽略读取失败
  }
  return ''
}

/**
 * 从当前模块路径反推 DSH profile 目录（兼容普通 node_modules 与 pnpm isolated 布局）。
 */
export function profileDirOf(moduleUrl, packageName) {
  const pkg = String(packageName ?? '').trim()
  if (!pkg) return ''
  let file = ''
  try {
    file = fileURLToPath(moduleUrl).replace(/\\/g, '/')
  } catch {
    return ''
  }
  const marker = `/node_modules/${pkg}/`
  const idx = file.lastIndexOf(marker)
  if (idx < 0) return ''
  const base = file.slice(0, idx)
  const pnpmIdx = base.indexOf('/node_modules/.pnpm/')
  const result = pnpmIdx >= 0 ? base.slice(0, pnpmIdx) : base
  return path.normalize(result)
}

export function readProfileDependency(profileDir, packageName) {
  const pkg = String(packageName ?? '').trim()
  if (!profileDir || !pkg) return ''
  try {
    const raw = fs
      .readFileSync(path.join(profileDir, 'package.json'), 'utf8')
      .replace(/^\uFEFF/, '')
    const json = JSON.parse(raw)
    const deps = { ...(json?.dependencies ?? {}), ...(json?.devDependencies ?? {}) }
    return deps[pkg] ? String(deps[pkg]).trim() : ''
  } catch {
    return ''
  }
}

/**
 * 分类当前插件在 profile 中的安装方式：
 * - local-dev：`link:` 或指向源码目录的 `file:`（非 .tgz），保护开发者源码，禁止自动覆盖
 * - tarball：`file:.../*.tgz` 或 `.tar.gz`（离线包安装，允许升级到新 .tgz）
 * - remote：`github:` / `https:` 等远端源（允许升级）
 * - registry：标准版本号（允许升级）
 * - missing：未在 profile package.json 中声明
 */
export function classifySpec(spec) {
  const s = String(spec ?? '').trim()
  if (!s) return 'missing'
  if (/^link:/i.test(s)) return 'local-dev'
  if (/^file:/i.test(s)) {
    return /\.(tgz|tar\.gz)$/i.test(s) ? 'tarball' : 'local-dev'
  }
  if (/^(github|https?|git\+)/i.test(s)) return 'remote'
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return 'other'
  return 'registry'
}

export function detectInstallCapability({
  profileDir = '',
  spec = '',
  platform = process.platform,
  exe = process.execPath,
} = {}) {
  const kind = profileDir ? classifySpec(spec) : 'local-dev'
  const managed = Boolean(profileDir) && (kind === 'tarball' || kind === 'remote' || kind === 'registry')
  if (!managed) {
    return {
      kind,
      managed: false,
      installMode: 'manual-only',
      reason:
        kind === 'local-dev'
          ? '当前为本地源码开发版（或未通过 profile node_modules 加载），为保护源码已禁用自动覆盖；可使用下方手动下载链接。'
          : '未在当前 profile 的 package.json 中找到该插件依赖记录，请使用下方手动下载与安装命令。',
    }
  }
  if (platform === 'win32') {
    const isDesktopExe = Boolean(exe) && /\.exe$/i.test(exe) && !/^node(\.exe)?$/i.test(path.basename(exe))
    if (isDesktopExe) {
      return {
        kind,
        managed: true,
        installMode: 'windows-auto-restart',
        reason: '支持一键下载校验并在重启 DSH 桌面端时自动完成替换（失败自动回滚）。',
      }
    }
    return {
      kind,
      managed: true,
      installMode: 'manual-only',
      reason: '当前 Windows 环境为 CLI/Node 启动（非桌面 .exe），支持在线下载校验，请下载后关闭 DSH 再运行安装命令或使用手动下载链接。',
    }
  }
  if (platform === 'android') {
    return {
      kind,
      managed: false,
      installMode: 'manual-only',
      reason: '手机端 dsh-go 建议直接点击下方「手动下载」或复制更新命令进行升级。',
    }
  }
  return {
    kind,
    managed: true,
    installMode: 'posix-inplace',
    reason: '支持一键下载校验并更新当前 profile 依赖（失败自动回滚），安装完成后重启 DSH 即可生效。',
  }
}

export function parseSha256Sums(text, tarballName) {
  const target = String(tarballName ?? '').trim()
  if (!text || !target) return ''
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/)
    if (!m) continue
    const file = path.basename(m[2].trim())
    if (file === target) return m[1].toLowerCase()
  }
  return ''
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function extractReleasePackageInfo(releaseJson, packageName, providerKind) {
  if (!releaseJson || typeof releaseJson !== 'object') return null
  const pkg = String(packageName ?? '').trim()
  const tag = String(releaseJson.tag_name ?? '').trim()
  if (!pkg || !tag) return null

  const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : []
  const re = new RegExp(`^${escapeRegExp(pkg)}-(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)\\.tgz$`)

  let matchedAsset = null
  let latestVersion = ''
  let checksumAsset = null
  for (const asset of assets) {
    const name = String(asset?.name ?? '').trim()
    if (!name) continue
    if (name === 'SHA256SUMS.txt') {
      checksumAsset = asset
      continue
    }
    const m = name.match(re)
    if (m) {
      const ver = normalizeVersion(m[1])
      if (ver && (!latestVersion || compareVersions(ver, latestVersion) > 0)) {
        latestVersion = ver
        matchedAsset = asset
      }
    }
  }

  // 若某些旧/同步中的 Release 尚未列全 assets，尝试从正文提取本包版本号
  if (!latestVersion) {
    const body = String(releaseJson.body ?? '')
    const title = String(releaseJson.name ?? '')
    const fallbackRe = new RegExp(`${escapeRegExp(pkg)}-(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)\\.tgz`)
    const m = (body + '\n' + title).match(fallbackRe)
    if (m) latestVersion = normalizeVersion(m[1])
  }
  if (!latestVersion) return null

  const assetUrl = String(matchedAsset?.browser_download_url ?? '').trim()
  const checksumUrl = String(checksumAsset?.browser_download_url ?? '').trim()
  const manualLinks = buildManualLinks({
    packageName: pkg,
    releaseTag: tag,
    version: latestVersion,
    giteeAssetUrl: providerKind === 'gitee' ? assetUrl : '',
    githubAssetUrl: providerKind === 'github' ? assetUrl : '',
  })

  const downloadSources = []
  if (manualLinks.giteeDownloadUrl) {
    downloadSources.push({ name: 'Gitee Releases（国内镜像）', url: manualLinks.giteeDownloadUrl })
  }
  if (manualLinks.githubDownloadUrl) {
    downloadSources.push({ name: 'GitHub Releases', url: manualLinks.githubDownloadUrl })
  }

  const rawBody = String(releaseJson.body ?? '').trim()
  const releaseNotes = rawBody.length > 1600 ? `${rawBody.slice(0, 1600)}…` : rawBody

  return {
    releaseTag: tag,
    latestVersion,
    tarballName: manualLinks.tarballName,
    releaseTitle: String(releaseJson.name ?? tag).trim(),
    releaseNotes,
    publishedAt: String(releaseJson.published_at ?? releaseJson.created_at ?? '').trim(),
    checksumUrl: isAllowedReleaseUrl(checksumUrl) ? checksumUrl : '',
    manualLinks,
    downloadSources,
  }
}

async function fetchWithAllowedRedirects(
  url,
  { fetchImpl, signal, headers, allowCustomUrls = false } = {}
) {
  let currentUrl = String(url)
  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    if (!allowCustomUrls && !isAllowedReleaseUrl(currentUrl)) {
      throw makeCodeError('DISALLOWED_URL', `拒绝访问非官方白名单地址：${currentUrl}`)
    }
    const res = await fetchImpl(currentUrl, {
      signal,
      redirect: 'manual',
      headers,
    })
    if (res && res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location')
      if (!loc) return res
      currentUrl = new URL(loc, currentUrl).toString()
      continue
    }
    return res
  }
  throw makeCodeError('TOO_MANY_REDIRECTS', '下载地址重定向次数过多')
}

async function fetchJsonWithTimeout(url, { fetchImpl, timeoutMs, headers, allowCustomUrls = false }) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchWithAllowedRedirects(url, {
      fetchImpl,
      signal: ctrl.signal,
      headers,
      allowCustomUrls,
    })
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res ? res.status : '无响应'}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function fetchTextWithTimeout(url, { fetchImpl, timeoutMs, headers, maxBytes, allowCustomUrls = false }) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchWithAllowedRedirects(url, {
      fetchImpl,
      signal: ctrl.signal,
      headers,
      allowCustomUrls,
    })
    if (!res || !res.ok) return ''
    const buf = Buffer.from(await res.arrayBuffer())
    if (maxBytes && buf.length > maxBytes) return ''
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 检查最新版本（优先 Gitee Releases 国内免梯子镜像，失败自动切换 GitHub Releases）。
 */
export async function checkForUpdate({
  packageName,
  currentVersion = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = CHECK_TIMEOUT_MS,
  apiEndpoints = null,
  allowCustomUrls = false,
} = {}) {
  const pkg = String(packageName ?? '').trim()
  const current = normalizeVersion(currentVersion) || String(currentVersion ?? '').trim()
  const fallbackLinks = buildManualLinks({ packageName: pkg })
  if (!pkg) {
    return { ok: false, error: '缺少插件包名', currentVersion: current, manualLinks: fallbackLinks }
  }
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      error: '当前运行环境不支持 fetch，请直接使用下方手动下载链接。',
      currentVersion: current,
      manualLinks: fallbackLinks,
    }
  }

  const endpoints =
    Array.isArray(apiEndpoints) && apiEndpoints.length > 0
      ? apiEndpoints
      : [
          {
            kind: 'gitee',
            name: 'Gitee Releases（国内镜像）',
            url: `https://gitee.com/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}/releases/latest`,
          },
          {
            kind: 'github',
            name: 'GitHub Releases',
            url: `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
          },
        ]

  const tried = []
  for (const ep of endpoints) {
    try {
      const json = await fetchJsonWithTimeout(ep.url, {
        fetchImpl,
        timeoutMs,
        allowCustomUrls,
        headers: {
          accept: 'application/json',
          'user-agent': `${pkg}-selfupdate/${current || '0.0.0'}`,
        },
      })
      const info = extractReleasePackageInfo(json, pkg, ep.kind)
      if (!info) {
        tried.push(`${ep.name}：未找到 ${pkg} 的版本包`)
        continue
      }
      let expectedSha256 = ''
      const checksumCandidates = []
      if (info.checksumUrl) checksumCandidates.push(info.checksumUrl)
      if (info.releaseTag) {
        checksumCandidates.push(
          `${GITEE_RELEASES_PAGE}/download/${encodeURIComponent(info.releaseTag)}/SHA256SUMS.txt`,
          `${GITHUB_RELEASES_PAGE}/download/${encodeURIComponent(info.releaseTag)}/SHA256SUMS.txt`
        )
      }
      for (const cUrl of checksumCandidates) {
        if (!allowCustomUrls && !isAllowedReleaseUrl(cUrl)) continue
        const txt = await fetchTextWithTimeout(cUrl, {
          fetchImpl,
          timeoutMs: Math.min(8_000, timeoutMs),
          maxBytes: MAX_CHECKSUM_BYTES,
          allowCustomUrls,
          headers: {
            accept: 'text/plain',
            'user-agent': `${pkg}-selfupdate/${current || '0.0.0'}`,
          },
        })
        const parsed = parseSha256Sums(txt, info.tarballName)
        if (parsed) {
          expectedSha256 = parsed
          break
        }
      }

      const hasUpdate = current ? compareVersions(info.latestVersion, current) > 0 : true
      return {
        ok: true,
        source: ep.name,
        currentVersion: current,
        latestVersion: info.latestVersion,
        releaseTag: info.releaseTag,
        hasUpdate,
        tarballName: info.tarballName,
        expectedSha256,
        releaseTitle: info.releaseTitle,
        releaseNotes: info.releaseNotes,
        publishedAt: info.publishedAt,
        manualLinks: info.manualLinks,
        downloadSources: info.downloadSources,
        checkedAt: new Date().toISOString(),
        tried,
      }
    } catch (e) {
      const msg =
        e?.name === 'AbortError' || /aborted/i.test(String(e?.message ?? ''))
          ? `超时（${Math.round(timeoutMs / 1000)}秒）`
          : String(e?.message ?? e)
      tried.push(`${ep.name}：${msg}`)
    }
  }

  return {
    ok: false,
    error: `检查更新失败（${tried.join('；')}），可直接点击下方手动跳转链接查看与下载。`,
    tried,
    currentVersion: current,
    manualLinks: fallbackLinks,
    checkedAt: new Date().toISOString(),
  }
}

function cstr(buf) {
  const i = buf.indexOf(0)
  return Buffer.from(i < 0 ? buf : buf.subarray(0, i))
    .toString('utf8')
    .replace(/\/+$/, '')
}

function octal(buf) {
  const s = Buffer.from(buf).toString('ascii').replace(/[\0 ]+$/, '').trim()
  const n = parseInt(s, 8)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/**
 * 校验下载到的 .tgz 包：SHA256（若提供） + gunzip 防炸弹 + tar 扫描 package.json 与 lib/index.js。
 */
export function inspectPackageTarball(
  bytes,
  { packageName, expectedVersion = '', expectedSha256 = '' } = {}
) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw makeCodeError('EMPTY', '下载到的文件为空')
  }
  if (bytes.length > MAX_TARBALL_BYTES) {
    throw makeCodeError('TOO_BIG', `下载文件超过安全上限（${bytes.length} 字节）`)
  }

  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  const wantSha = String(expectedSha256 ?? '').trim().toLowerCase()
  if (wantSha) {
    if (!/^[0-9a-f]{64}$/.test(wantSha)) {
      throw makeCodeError('BAD_SHA256', '期望的 SHA256 格式无效')
    }
    if (actualSha256 !== wantSha) {
      throw makeCodeError(
        'SHA256_MISMATCH',
        `SHA256 校验未通过（期望 ${wantSha.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`
      )
    }
  }

  let raw
  try {
    raw = zlib.gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED_BYTES })
  } catch (e) {
    throw makeCodeError('NOT_GZIP', `不是有效的 .tgz 压缩包（${e?.message ?? e}）`)
  }

  let pkgName = ''
  let pkgVersion = ''
  let hasIndex = false
  let seen = 0

  for (let off = 0; off + 512 <= raw.length; ) {
    const head = raw.subarray(off, off + 512)
    if (head.every((b) => b === 0)) break
    const fname = cstr(head.subarray(0, 100))
    const prefix = cstr(head.subarray(345, 500))
    const size = octal(head.subarray(124, 136))
    const type = String.fromCharCode(head[156] || 48)
    const full = prefix ? `${prefix}/${fname}` : fname
    const body = off + 512
    if (body + size > raw.length) {
      throw makeCodeError('TRUNCATED', '压缩包内容不完整（已截断）')
    }
    seen += 1
    if (seen > 20_000) {
      throw makeCodeError('TOO_MANY', '压缩包内文件数量异常，拒绝安装')
    }
    // 路径安全校验：拒绝路径穿越、绝对路径、反斜杠、控制字符及软/硬链接
    if (type === '1' || type === '2' || type === '3' || type === '4' || type === '6') {
      throw makeCodeError('UNSAFE_LINK', `压缩包包含不允许的链接或特殊文件类型（${type}），拒绝安装`)
    }
    const isMetaHeader = type === 'x' || type === 'g' || type === 'L' || type === 'K'
    if (!isMetaHeader) {
      if (
        !full ||
        full.startsWith('/') ||
        full.startsWith('\\') ||
        full.includes('\\') ||
        /^[A-Za-z]:/.test(full) ||
        /[\x00-\x1f\x7f]/.test(full) ||
        full.split('/').some((seg) => seg === '..')
      ) {
        throw makeCodeError('UNSAFE_PATH', `压缩包包含不安全路径（${full.slice(0, 80)}），拒绝安装`)
      }
    }
    const isRegularFile = type === '0' || type === '\0'
    const m = full.match(/^([^/]+)\/(package\.json|lib\/index\.js)$/)
    if (m && isRegularFile) {
      if (m[2] === 'package.json') {
        try {
          const parsed = JSON.parse(raw.subarray(body, body + size).toString('utf8'))
          pkgName = String(parsed?.name ?? '').trim()
          pkgVersion = String(parsed?.version ?? '').trim()
        } catch {
          throw makeCodeError('BAD_JSON', '压缩包内 package.json 解析失败')
        }
      } else if (m[2] === 'lib/index.js') {
        hasIndex = true
      }
    }
    off = body + Math.ceil(size / 512) * 512
  }

  if (!pkgName) throw makeCodeError('NO_PACKAGE_JSON', '压缩包缺少 package/package.json')
  if (packageName && pkgName !== packageName) {
    throw makeCodeError('WRONG_PACKAGE', `压缩包包名为 ${pkgName}，不是 ${packageName}`)
  }
  if (!hasIndex) throw makeCodeError('NO_ENTRY', '压缩包缺少 lib/index.js 入口文件')
  const wantVer = normalizeVersion(expectedVersion)
  if (wantVer && normalizeVersion(pkgVersion) !== wantVer) {
    throw makeCodeError(
      'WRONG_VERSION',
      `压缩包内版本为 ${pkgVersion || '空'}，与目标版本 ${wantVer} 不一致`
    )
  }

  return {
    name: pkgName,
    version: normalizeVersion(pkgVersion) || pkgVersion,
    sha256: actualSha256,
    sha256Verified: Boolean(wantSha),
  }
}

/**
 * 下载并双重校验（SHA256 + tar 解包验证），落盘为原子 rename；失败清理 .part。
 */
export async function downloadVerifiedTarball({
  packageName,
  version,
  releaseTag = '',
  dir,
  sources = null,
  expectedSha256 = '',
  fetchImpl = globalThis.fetch,
  perSourceTimeoutMs = PER_SOURCE_TIMEOUT_MS,
  budgetMs = DOWNLOAD_BUDGET_MS,
  onProgress = () => {},
  allowCustomUrls = false,
} = {}) {
  const pkg = String(packageName ?? '').trim()
  const ver = normalizeVersion(version)
  if (!pkg || !ver) return { ok: false, error: '插件包名或目标版本号无效', tried: [] }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, error: '当前环境不支持 fetch，请使用手动下载链接', tried: [] }
  }

  let list = Array.isArray(sources) && sources.length > 0 ? sources : []
  if (list.length === 0 && releaseTag) {
    const links = buildManualLinks({ packageName: pkg, releaseTag, version: ver })
    if (links.giteeDownloadUrl) {
      list.push({ name: 'Gitee Releases（国内镜像）', url: links.giteeDownloadUrl })
    }
    if (links.githubDownloadUrl) {
      list.push({ name: 'GitHub Releases', url: links.githubDownloadUrl })
    }
  }
  if (list.length === 0) {
    return { ok: false, error: '没有可用的官方下载地址，请先点击「检查更新」', tried: [] }
  }

  const dest = path.join(dir, `${pkg}-${ver}.tgz`)
  const part = `${dest}.part`
  await fsp.mkdir(dir, { recursive: true })

  const tried = []
  const deadline = Date.now() + Math.max(5_000, Number(budgetMs) || DOWNLOAD_BUDGET_MS)
  const progress = typeof onProgress === 'function' ? onProgress : () => {}

  for (const src of list) {
    const left = deadline - Date.now()
    if (left <= 0) {
      tried.push('整体超时')
      break
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), Math.min(left, perSourceTimeoutMs))
    try {
      const res = await fetchWithAllowedRedirects(src.url, {
        fetchImpl,
        signal: ctrl.signal,
        allowCustomUrls,
        headers: {
          accept: 'application/gzip, application/octet-stream',
          'user-agent': `${pkg}-selfupdate/${ver}`,
        },
      })
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '无响应'}`)
      const total = Number(res.headers?.get?.('content-length') ?? 0) || 0
      if (total > MAX_TARBALL_BYTES) throw new Error(`文件过大（${total} 字节）`)

      const chunks = []
      let got = 0
      if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of res.body) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          got += b.length
          if (got > MAX_TARBALL_BYTES) throw new Error('文件大小超出限制')
          chunks.push(b)
          progress({ bytes: got, total })
        }
      } else {
        const b = Buffer.from(await res.arrayBuffer())
        got = b.length
        chunks.push(b)
        progress({ bytes: got, total })
      }
      const buf = Buffer.concat(chunks)
      const verified = inspectPackageTarball(buf, {
        packageName: pkg,
        expectedVersion: ver,
        expectedSha256,
      })
      await fsp.writeFile(part, buf)
      await fsp.rename(part, dest)
      return {
        ok: true,
        file: dest,
        bytes: buf.length,
        source: src.name,
        sha256: verified.sha256,
        sha256Verified: verified.sha256Verified,
      }
    } catch (e) {
      const msg =
        e?.name === 'AbortError' || /aborted/i.test(String(e?.message ?? ''))
          ? `等待 ${Math.round(perSourceTimeoutMs / 1000)} 秒超时`
          : String(e?.message ?? e)
      tried.push(`${src.name}：${msg}`)
      try {
        await fsp.rm(part, { force: true })
      } catch {
        // ignore
      }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    ok: false,
    error: `下载校验失败（${tried.join('；')}）。可重试，或直接点击下方手动跳转链接下载安装。`,
    tried,
  }
}

/**
 * 查找 DSH 桌面版自带的 node 与 pnpm 脚本（找不到则退回 PATH）。
 */
export function resolveRuntimeBins({ exe = process.execPath, exists = fs.existsSync, platform = process.platform } = {}) {
  const appDir = path.dirname(String(exe ?? ''))
  const bases = [appDir, path.join(appDir, '..')]
  const nodeName = platform === 'win32' ? 'node.exe' : 'node'
  for (const base of bases) {
    const dep = path.join(base, 'resources', 'runtime', 'primary-runtime', 'dependencies')
    const nodeBin = path.join(dep, 'node', 'bin', nodeName)
    const pnpmScript = path.join(dep, 'pnpm', 'bin', 'pnpm.mjs')
    try {
      if (exists(nodeBin) && exists(pnpmScript)) return { nodeBin, pnpmScript }
    } catch {
      // ignore
    }
  }
  return { nodeBin: '', pnpmScript: '' }
}

/**
 * 生成 Windows 安装批处理（UTF-8 无 BOM；按 PID 等宿主退出 → 备份 → pnpm add 本地已校验 tgz → 校验版本 → 失败回滚 → 重开宿主）。
 */
export function buildWindowsInstallScript({
  packageName,
  version,
  profileDir,
  tarballPath,
  exe,
  nodeBin = '',
  pnpmScript = '',
  logFile,
  backupDir,
  pid = 0,
} = {}) {
  const pkg = String(packageName ?? '').trim()
  const ver = normalizeVersion(version)
  if (!pkg || !ver) throw new Error('无效的插件包名或版本号')
  if (!profileDir) throw new Error('缺少 profile 目录')
  if (!tarballPath) throw new Error('缺少已下载的 .tgz 路径')
  if (!exe) throw new Error('缺少宿主可执行文件路径')

  const q = (s) =>
    String(s ?? '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/%/g, '%%')
      .replace(/"/g, '')
  const qPath = (s) => q(s).replace(/\//g, '\\')
  const hostName = path.basename(exe)
  const pnpmCmd = nodeBin && pnpmScript ? `"${qPath(nodeBin)}" "${qPath(pnpmScript)}"` : 'pnpm'
  const nodeExec = nodeBin ? `"${qPath(nodeBin)}"` : 'node'
  const modDir = pkg.replace(/\//g, '\\')

  return [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal enableextensions',
    `set "LOG=${qPath(logFile)}"`,
    `set "BK=${qPath(backupDir)}"`,
    `set "PROFILE=${qPath(profileDir)}"`,
    `set "TGZ=${qPath(tarballPath)}"`,
    'echo. >> "%LOG%"',
    `echo ==== ${pkg} self-update to v${ver} ==== >> "%LOG%"`,
    'echo [1/5] wait for host to exit >> "%LOG%"',
    'timeout /t 2 /nobreak >nul',
    `taskkill /F ${pid > 0 ? `/PID ${q(pid)}` : `/IM "${q(hostName)}"`} >> "%LOG%" 2>&1`,
    'set /a N=0',
    ':waitloop',
    'set /a N+=1',
    pid > 0
      ? `tasklist /FI "PID eq ${q(pid)}" 2>nul | find "${q(pid)}" >nul`
      : `tasklist /FI "IMAGENAME eq ${q(hostName)}" 2>nul | find /I "${q(hostName)}" >nul`,
    'if errorlevel 1 goto exited',
    'if %N% GEQ 60 goto exittimeout',
    'timeout /t 1 /nobreak >nul',
    'goto waitloop',
    ':exittimeout',
    'echo [1/5] host still running after 60s - abort, nothing changed >> "%LOG%"',
    'goto relaunch',
    ':exited',
    'echo [2/5] backup profile metadata >> "%LOG%"',
    'mkdir "%BK%" 2>nul',
    'copy /Y "%PROFILE%\\package.json" "%BK%\\package.json" >nul 2>&1',
    'copy /Y "%PROFILE%\\pnpm-lock.yaml" "%BK%\\pnpm-lock.yaml" >nul 2>&1',
    `if exist "%PROFILE%\\node_modules\\${modDir}" (`,
    '  if not exist "%BK%\\pkg" mkdir "%BK%\\pkg"',
    `  xcopy /E /I /H /Y "%PROFILE%\\node_modules\\${modDir}" "%BK%\\pkg" >> "%LOG%" 2>&1`,
    ')',
    'cd /d "%PROFILE%"',
    'echo [3/5] install verified tarball >> "%LOG%"',
    `${pnpmCmd} add "%TGZ%" --config.minimumReleaseAge=0 >> "%LOG%" 2>&1`,
    'if errorlevel 1 goto rollback',
    'echo [4/5] verify installed version >> "%LOG%"',
    `${nodeExec} -e "const p=require('./node_modules/${pkg}/package.json');if(p.version!=='${ver}'){console.error('got '+p.version);process.exit(3)}" >> "%LOG%" 2>&1`,
    'if errorlevel 1 goto rollback',
    'echo [5/5] installed OK >> "%LOG%"',
    'goto relaunch',
    ':rollback',
    'echo [4/5] FAILED - rolling back to previous version >> "%LOG%"',
    'copy /Y "%BK%\\package.json" "%PROFILE%\\package.json" >nul 2>&1',
    'copy /Y "%BK%\\pnpm-lock.yaml" "%PROFILE%\\pnpm-lock.yaml" >nul 2>&1',
    'if exist "%BK%\\pkg" (',
    `  rmdir /S /Q "%PROFILE%\\node_modules\\${modDir}" >> "%LOG%" 2>&1`,
    `  xcopy /E /I /H /Y "%BK%\\pkg" "%PROFILE%\\node_modules\\${modDir}" >> "%LOG%" 2>&1`,
    ')',
    'cd /d "%PROFILE%"',
    `${pnpmCmd} install --config.minimumReleaseAge=0 >> "%LOG%" 2>&1`,
    'echo [4/5] rollback done >> "%LOG%"',
    ':relaunch',
    'echo [5/5] restart host >> "%LOG%"',
    `start "" "${qPath(exe)}"`,
    'exit /b 0',
    '',
  ].join('\r\n')
}

export function buildWindowsVbsLauncher(cmdPath) {
  const inner = String(cmdPath ?? '').replace(/[\r\n]/g, '').replace(/"/g, '""')
  return [
    "' compact plugin self-update launcher",
    'Set sh = CreateObject("WScript.Shell")',
    `sh.Run "cmd /c ""${inner}""", 0, False`,
    'Set sh = Nothing',
    '',
  ].join('\r\n')
}

export function encodeUtf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(text ?? ''), 'utf16le')])
}

function runExecFile(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 4 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout
        err.stderr = stderr
        reject(err)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function runPosixInplaceInstall({
  packageName,
  version,
  profileDir,
  tarballPath,
  updatesDir,
  nodeBin = '',
  pnpmScript = '',
  execFileImpl = runExecFile,
}) {
  const logFile = path.join(updatesDir, 'last.log')
  const backupDir = path.join(updatesDir, `backup-v${version}-${Date.now()}`)
  await fsp.mkdir(backupDir, { recursive: true })

  const pkgJsonPath = path.join(profileDir, 'package.json')
  const lockPath = path.join(profileDir, 'pnpm-lock.yaml')
  const backupPkgPath = path.join(backupDir, 'package.json')
  const backupLockPath = path.join(backupDir, 'pnpm-lock.yaml')
  const hadPkg = fs.existsSync(pkgJsonPath)
  const hadLock = fs.existsSync(lockPath)
  if (hadPkg) await fsp.copyFile(pkgJsonPath, backupPkgPath)
  if (hadLock) await fsp.copyFile(lockPath, backupLockPath)

  const cmd = nodeBin && pnpmScript ? nodeBin : 'pnpm'
  const addArgs =
    nodeBin && pnpmScript
      ? [pnpmScript, 'add', tarballPath, '--config.minimumReleaseAge=0']
      : ['add', tarballPath, '--config.minimumReleaseAge=0']
  const rollbackArgs =
    nodeBin && pnpmScript
      ? [pnpmScript, 'install', '--config.minimumReleaseAge=0']
      : ['install', '--config.minimumReleaseAge=0']

  const logLines = [`==== ${packageName} self-update to v${version} (${new Date().toISOString()}) ====`]
  try {
    const out = await execFileImpl(cmd, addArgs, { cwd: profileDir, timeout: 120_000 })
    if (out?.stdout) logLines.push(out.stdout.trim())
    if (out?.stderr) logLines.push(out.stderr.trim())

    const installedPkgPath = path.join(profileDir, 'node_modules', packageName, 'package.json')
    const installed = JSON.parse(fs.readFileSync(installedPkgPath, 'utf8').replace(/^\uFEFF/, ''))
    if (normalizeVersion(installed?.version) !== normalizeVersion(version)) {
      throw new Error(`安装后版本不匹配：期望 ${version}，实际 ${installed?.version ?? '未知'}`)
    }
    logLines.push(`installed OK: ${packageName}@${version}`)
    await fsp.appendFile(logFile, `${logLines.join('\n')}\n`, 'utf8')
    return { ok: true, logFile }
  } catch (err) {
    logLines.push(`install FAILED: ${err?.message ?? err}`)
    if (err?.stderr) logLines.push(String(err.stderr).trim())
    try {
      if (hadPkg && fs.existsSync(backupPkgPath)) await fsp.copyFile(backupPkgPath, pkgJsonPath)
      if (hadLock && fs.existsSync(backupLockPath)) await fsp.copyFile(backupLockPath, lockPath)
      await execFileImpl(cmd, rollbackArgs, { cwd: profileDir, timeout: 120_000 })
      logLines.push('rollback done')
    } catch (rbErr) {
      logLines.push(`rollback warning: ${rbErr?.message ?? rbErr}`)
    }
    try {
      await fsp.appendFile(logFile, `${logLines.join('\n')}\n`, 'utf8')
    } catch {
      // ignore
    }
    return { ok: false, error: `安装失败并已尝试回滚：${err?.message ?? err}`, logFile }
  }
}

export async function tailUpdateLog(logFile, maxLines = 12) {
  try {
    const text = await fsp.readFile(logFile, 'utf8')
    const lines = text.split(/\r?\n/).filter((l) => l.trim())
    return lines.slice(-maxLines).join('\n')
  } catch {
    return ''
  }
}

const AUTO_CHECK_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const AUTO_CHECK_FAIL_BACKOFF_MS = 30 * 60 * 1000

/**
 * 创建单插件自更新状态机（不跨重启持久化下载/安装中间状态，仅安全缓存最近一次版本检查元信息供设置页静默提示）。
 */
export function createSelfUpdater({
  packageName,
  stateDir,
  currentVersion = '',
  moduleUrl = import.meta.url,
  fetchImpl = globalThis.fetch,
  exe = process.execPath,
  platform = process.platform,
  pid = process.pid,
  nodeBin = '',
  pnpmScript = '',
  spawnImpl = spawn,
  execFileImpl = runExecFile,
  checkImpl = checkForUpdate,
  downloadImpl = downloadVerifiedTarball,
  installCheckMs = 12_000,
  autoCheckCacheTtlMs = AUTO_CHECK_CACHE_TTL_MS,
  nowImpl = () => Date.now(),
  allowCustomUrls = false,
} = {}) {
  const pkg = String(packageName ?? '').trim()
  const updatesDir = path.join(stateDir, 'updates')
  const logFile = path.join(updatesDir, 'last.log')
  const cacheFile = path.join(updatesDir, 'last-check.json')
  const current =
    normalizeVersion(currentVersion) || readCurrentPackageVersion(moduleUrl) || String(currentVersion ?? '').trim()

  const detectedBins = resolveRuntimeBins({ exe, platform })
  const effectiveNodeBin = nodeBin || detectedBins.nodeBin
  const effectivePnpmScript = pnpmScript || detectedBins.pnpmScript

  function loadCachedCheck() {
    try {
      if (!fs.existsSync(cacheFile)) return null
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) return null
      if (parsed.packageName && parsed.packageName !== pkg) return null
      const latestVersion = normalizeVersion(parsed.latestVersion)
      if (!latestVersion) return null
      const checkedAtMs = Number(parsed.checkedAtMs || 0)
      if (!Number.isFinite(checkedAtMs) || checkedAtMs <= 0) return null
      const hasUpdate = current ? compareVersions(latestVersion, current) > 0 : true
      return {
        ...parsed,
        packageName: pkg,
        currentVersion: current,
        latestVersion,
        hasUpdate,
        checkedAtMs,
        checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : new Date(checkedAtMs).toISOString(),
        cached: true,
      }
    } catch {
      return null
    }
  }

  function saveCachedCheck(res, checkedAtMs) {
    if (!res || res.ok !== true || !res.latestVersion) return
    try {
      fs.mkdirSync(updatesDir, { recursive: true })
      const payload = {
        ...res,
        packageName: pkg,
        checkedAtMs,
        checkedAt: new Date(checkedAtMs).toISOString(),
      }
      delete payload.cached
      fs.writeFileSync(cacheFile, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    } catch {
      // 忽略缓存落盘失败，不影响正常检查流程
    }
  }

  let lastCheck = loadCachedCheck()
  let lastFailedAtMs = 0
  let checking = false
  let downloading = false
  let installing = false
  let armedWatch = null
  let state = {
    phase: 'idle', // idle | downloading | prepared | installing | installed_restart_required | failed
    version: '',
    releaseTag: '',
    bytes: 0,
    total: 0,
    source: '',
    file: '',
    sha256: '',
    sha256Verified: false,
    note: '',
    error: '',
    updatedAt: '',
  }

  function getCapability() {
    const profileDir = profileDirOf(moduleUrl, pkg)
    const spec = profileDir ? readProfileDependency(profileDir, pkg) : ''
    return {
      profileDir,
      spec,
      ...detectInstallCapability({ profileDir, spec, platform, exe }),
    }
  }

  function getStatus() {
    const cap = getCapability()
    const manualLinks =
      lastCheck?.manualLinks ??
      buildManualLinks({
        packageName: pkg,
        releaseTag: state.releaseTag,
        version: state.version,
      })

    return {
      packageName: pkg,
      currentVersion: current,
      platform,
      checking,
      phase: state.phase,
      targetVersion: state.version,
      releaseTag: state.releaseTag,
      bytes: state.bytes,
      total: state.total,
      source: state.source,
      file: state.file,
      sha256: state.sha256,
      sha256Verified: state.sha256Verified,
      note: state.note,
      error: state.error,
      updatedAt: state.updatedAt,
      kind: cap.kind,
      managed: cap.managed,
      installMode: cap.installMode,
      installReason: cap.reason,
      profileDir: cap.profileDir,
      canDownload: Boolean(lastCheck?.ok && lastCheck?.latestVersion && !downloading && !installing),
      canInstall:
        state.phase === 'prepared' &&
        Boolean(state.file) &&
        cap.installMode !== 'manual-only' &&
        !installing,
      lastCheck,
      checkedAt: lastCheck?.checkedAt || '',
      autoCheckCached: Boolean(lastCheck?.ok && lastCheck?.cached),
      autoCheckCacheTtlMs,
      manualLinks,
      logFile,
    }
  }

  async function check({ silent = false, force = false } = {}) {
    const now = nowImpl()
    if (silent && !force) {
      if (
        lastCheck?.ok &&
        Number.isFinite(lastCheck.checkedAtMs) &&
        now - lastCheck.checkedAtMs < autoCheckCacheTtlMs
      ) {
        const latestVersion = normalizeVersion(lastCheck.latestVersion)
        const hasUpdate = current && latestVersion ? compareVersions(latestVersion, current) > 0 : Boolean(lastCheck.hasUpdate)
        lastCheck = { ...lastCheck, currentVersion: current, hasUpdate, cached: true }
        return lastCheck
      }
      if (lastFailedAtMs > 0 && now - lastFailedAtMs < AUTO_CHECK_FAIL_BACKOFF_MS) {
        return lastCheck ?? { ok: false, skipped: true, currentVersion: current, error: '近期静默检查未达官方源，稍后重试' }
      }
    }
    if (checking) {
      return lastCheck ?? { ok: false, error: '正在检查更新，请稍候…', currentVersion: current }
    }
    checking = true
    try {
      const res = await checkImpl({
        packageName: pkg,
        currentVersion: current,
        fetchImpl,
        allowCustomUrls,
      })
      const checkedAtMs = nowImpl()
      if (res && res.ok) {
        const enriched = {
          ...res,
          packageName: pkg,
          checkedAtMs,
          checkedAt: new Date(checkedAtMs).toISOString(),
          cached: false,
        }
        lastCheck = enriched
        lastFailedAtMs = 0
        saveCachedCheck(enriched, checkedAtMs)
        return enriched
      }
      lastFailedAtMs = checkedAtMs
      if (!silent || !lastCheck?.ok) {
        lastCheck = res
      }
      return res
    } finally {
      checking = false
    }
  }

  async function startDownload(requestedVersion = '', options = {}) {
    if (requestedVersion !== undefined && requestedVersion !== null && typeof requestedVersion !== 'string') {
      return { ok: false, code: 'INVALID_VERSION', error: '目标版本号必须为字符串。' }
    }
    const opts = options && typeof options === 'object' ? options : {}
    const requestedVer = typeof requestedVersion === 'string' ? requestedVersion : ''
    const allowUnverified = opts.allowUnverified === true
    if (downloading || installing) {
      return { ok: false, error: '当前已有下载或安装任务正在进行，请稍候。' }
    }
    if (!lastCheck || !lastCheck.ok || !lastCheck.latestVersion) {
      return { ok: false, error: '请先点击「检查更新」获取官方最新版本信息。' }
    }
    const wantVer = normalizeVersion(requestedVer || lastCheck.latestVersion)
    if (!wantVer || wantVer !== normalizeVersion(lastCheck.latestVersion)) {
      return {
        ok: false,
        error: `仅允许下载最近一次官方检查确认的版本（v${lastCheck.latestVersion}）。`,
      }
    }
    const expectedSha256 = String(lastCheck.expectedSha256 || '').trim()
    if (!allowUnverified && !expectedSha256) {
      return {
        ok: false,
        code: 'SHA256_REQUIRED',
        error:
          '官方未提供有效 SHA256 校验和，已拒绝自动下载（fail-closed）。请使用手动下载链接并在本地核对 SHA256 后安装。',
        manualLinks: lastCheck.manualLinks || buildManualLinks({ packageName: pkg }),
      }
    }

    downloading = true
    state = {
      phase: 'downloading',
      version: wantVer,
      releaseTag: lastCheck.releaseTag || '',
      bytes: 0,
      total: 0,
      source: '',
      file: '',
      sha256: '',
      sha256Verified: false,
      note: allowUnverified && !expectedSha256
        ? '正在从官方源下载安装包（已显式跳过 SHA256 强校验，仅做结构校验）…'
        : '正在从官方源下载并执行 SHA256 强校验…',
      error: '',
      updatedAt: new Date().toISOString(),
    }

    const downloadSources = lastCheck.downloadSources || []
    const releaseTag = lastCheck.releaseTag || ''

    ;(async () => {
      try {
        const res = await downloadImpl({
          packageName: pkg,
          version: wantVer,
          releaseTag,
          dir: updatesDir,
          sources: downloadSources,
          expectedSha256,
          fetchImpl,
          allowCustomUrls,
          onProgress: ({ bytes, total }) => {
            state = {
              ...state,
              bytes: Math.max(state.bytes, Number(bytes) || 0),
              total: Number(total) || state.total,
            }
          },
        })
        if (!res.ok) {
          state = {
            ...state,
            phase: 'failed',
            error: res.error,
            note: '',
            updatedAt: new Date().toISOString(),
          }
          return
        }
        state = {
          ...state,
          phase: 'prepared',
          bytes: res.bytes,
          total: res.bytes,
          source: res.source || '',
          file: res.file || '',
          sha256: res.sha256 || '',
          sha256Verified: Boolean(res.sha256Verified),
          note: res.sha256Verified
            ? '已下载并通过 SHA256 + 解包双校验，可执行安装。'
            : '警告：安装包未通过 SHA256 校验（仅显式跳过模式下允许），不建议执行自动安装。',
          error: '',
          updatedAt: new Date().toISOString(),
        }
      } catch (e) {
        state = {
          ...state,
          phase: 'failed',
          error: `下载过程异常：${e?.message ?? e}`,
          note: '',
          updatedAt: new Date().toISOString(),
        }
      } finally {
        downloading = false
      }
    })()

    return { ok: true, phase: 'downloading', version: wantVer }
  }

  async function install(requestedVersion = '', options = {}) {
    if (requestedVersion !== undefined && requestedVersion !== null && typeof requestedVersion !== 'string') {
      return { ok: false, code: 'INVALID_VERSION', error: '目标版本号必须为字符串。' }
    }
    const opts = options && typeof options === 'object' ? options : {}
    const requestedVer = typeof requestedVersion === 'string' ? requestedVersion : ''
    const allowUnverified = opts.allowUnverified === true
    if (installing) return { ok: false, error: '正在执行安装，请勿重复点击。' }
    const ver = normalizeVersion(requestedVer || state.version)
    if (!ver) return { ok: false, error: '目标版本号无效。' }
    if (state.phase !== 'prepared' || normalizeVersion(state.version) !== ver || !state.file) {
      return { ok: false, error: '请先下载并校验该版本，再执行安装。' }
    }
    if (!allowUnverified && state.sha256Verified !== true) {
      return {
        ok: false,
        code: 'SHA256_NOT_VERIFIED',
        error:
          '本地安装包未完成 SHA256 校验（sha256Verified !== true），已拒绝自动安装（fail-closed）。请重新下载或使用手动安装方式。',
        manualLinks: lastCheck?.manualLinks || buildManualLinks({ packageName: pkg, version: ver }),
      }
    }
    if (!fs.existsSync(state.file)) {
      return { ok: false, error: '本地校验包不存在，请重新下载。' }
    }

    const cap = getCapability()
    if (cap.installMode === 'manual-only') {
      return { ok: false, error: cap.reason }
    }

    installing = true
    try {
      await fsp.mkdir(updatesDir, { recursive: true })
      if (cap.installMode === 'windows-auto-restart') {
        const suffix = `-${Date.now()}`
        const scriptPath = path.join(updatesDir, `install-v${ver}${suffix}.cmd`)
        const vbsPath = path.join(updatesDir, `install-v${ver}${suffix}.vbs`)
        const backupDir = path.join(updatesDir, `backup-v${ver}${suffix}`)
        const script = buildWindowsInstallScript({
          packageName: pkg,
          version: ver,
          profileDir: cap.profileDir,
          tarballPath: state.file,
          exe,
          nodeBin: effectiveNodeBin,
          pnpmScript: effectivePnpmScript,
          logFile,
          backupDir,
          pid,
        })
        await fsp.writeFile(scriptPath, script, 'utf8')
        await fsp.writeFile(vbsPath, encodeUtf16LeWithBom(buildWindowsVbsLauncher(scriptPath)))

        let prevLogSize = -1
        let prevLogMtimeMs = 0
        try {
          const prevStat = fs.statSync(logFile)
          prevLogSize = prevStat.size
          prevLogMtimeMs = prevStat.mtimeMs
        } catch {
          // 尚无历史日志
        }

        const child = spawnImpl('wscript.exe', ['//B', '//Nologo', vbsPath], {
          cwd: updatesDir,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
        if (child && typeof child.unref === 'function') child.unref()

        state = {
          ...state,
          phase: 'installing',
          note: '已启动后台升级脚本：正在关闭并替换新版，完成后将自动重启 DSH。',
          error: '',
          updatedAt: new Date().toISOString(),
        }

        if (armedWatch) clearTimeout(armedWatch)
        armedWatch = setTimeout(() => {
          armedWatch = null
          try {
            if (state.phase !== 'installing') return
            let wrote = false
            try {
              const curStat = fs.statSync(logFile)
              wrote = curStat.size !== prevLogSize || curStat.mtimeMs > prevLogMtimeMs
            } catch {
              wrote = false
            }
            if (wrote) return
            installing = false
            state = {
              ...state,
              phase: 'failed',
              error: `后台安装脚本未能启动，可手动双击运行脚本或使用下方手动下载命令重新安装。`,
              note: '',
              updatedAt: new Date().toISOString(),
            }
          } catch {
            // ignore
          }
        }, installCheckMs)
        if (typeof armedWatch.unref === 'function') armedWatch.unref()

        return {
          ok: true,
          phase: 'installing',
          installMode: cap.installMode,
          scriptPath,
          note: state.note,
        }
      }

      // POSIX（Linux / macOS）直接更新 profile 依赖并校验，完成后提示用户重启 DSH
      state = {
        ...state,
        phase: 'installing',
        note: '正在更新当前 profile 插件依赖并核验版本…',
        error: '',
        updatedAt: new Date().toISOString(),
      }
      const res = await runPosixInplaceInstall({
        packageName: pkg,
        version: ver,
        profileDir: cap.profileDir,
        tarballPath: state.file,
        updatesDir,
        nodeBin: effectiveNodeBin,
        pnpmScript: effectivePnpmScript,
        execFileImpl,
      })
      if (!res.ok) {
        state = {
          ...state,
          phase: 'failed',
          error: res.error,
          note: '',
          updatedAt: new Date().toISOString(),
        }
        return { ok: false, error: res.error }
      }
      state = {
        ...state,
        phase: 'installed_restart_required',
        note: `已安装 ${pkg}@${ver} 并校验通过，请重启 DSH 生效。`,
        error: '',
        updatedAt: new Date().toISOString(),
      }
      return {
        ok: true,
        phase: 'installed_restart_required',
        installMode: cap.installMode,
        note: state.note,
      }
    } catch (e) {
      state = {
        ...state,
        phase: 'failed',
        error: `安装启动失败：${e?.message ?? e}`,
        note: '',
        updatedAt: new Date().toISOString(),
      }
      return { ok: false, error: state.error }
    } finally {
      if (state.phase !== 'installing') installing = false
    }
  }

  return {
    status: getStatus,
    check,
    startDownload,
    install,
    tailLog: (maxLines = 12) => tailUpdateLog(logFile, maxLines),
  }
}
