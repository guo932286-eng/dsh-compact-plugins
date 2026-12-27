import fs from 'node:fs'
import path from 'node:path'

const token = String(process.env.GITEE_TOKEN || '').trim()
const owner = String(process.env.GITEE_OWNER || 'guo-yuxuan123456').trim()
const repo = String(process.env.GITEE_REPO || 'dsh-compact-plugins').trim()
const tag = String(process.env.RELEASE_TAG || '').trim()
const title = String(process.env.RELEASE_TITLE || tag).trim()
const notesFile = String(process.env.RELEASE_NOTES_FILE || '/tmp/release-notes.md').trim()
const files = process.argv.slice(2).filter(Boolean)

if (!token) {
  console.log('[gitee-release] GITEE_TOKEN is not configured; skipping Gitee release sync.')
  process.exit(0)
}
if (!owner || !repo || !tag) {
  console.error('[gitee-release] Missing required GITEE_OWNER, GITEE_REPO, or RELEASE_TAG.')
  process.exit(1)
}

const body = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : title
const baseUrl = `https://gitee.com/api/v5/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`

async function apiJson(method, endpoint, payload = null, allow404 = false) {
  const url =
    method === 'GET' || method === 'DELETE'
      ? `${baseUrl}${endpoint}${endpoint.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`
      : `${baseUrl}${endpoint}`
  const opts = { method, headers: { 'User-Agent': 'dsh-compact-plugins-release' } }
  if (payload !== null) {
    opts.headers['Content-Type'] = 'application/json; charset=utf-8'
    opts.body = JSON.stringify({ access_token: token, ...payload })
  }
  const res = await fetch(url, opts)
  const text = await res.text()
  if (allow404 && res.status === 404) return null
  if (!res.ok) {
    throw new Error(`Gitee API ${method} ${endpoint} failed (${res.status}): ${text.slice(0, 300)}`)
  }
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text }
  }
}

async function uploadAttachment(releaseId, filePath) {
  const filename = path.basename(filePath)
  const buf = fs.readFileSync(filePath)
  const form = new FormData()
  form.append('access_token', token)
  form.append('file', new Blob([buf]), filename)

  const res = await fetch(`${baseUrl}/releases/${releaseId}/attach_files`, {
    method: 'POST',
    headers: { 'User-Agent': 'dsh-compact-plugins-release' },
    body: form,
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Gitee upload ${filename} failed (${res.status}): ${text.slice(0, 300)}`)
  }
  console.log(`[gitee-release] Uploaded attachment: ${filename} (${buf.length} bytes)`)
}

async function main() {
  console.log(`[gitee-release] Syncing ${owner}/${repo} release ${tag}...`)
  let release = await apiJson('GET', `/releases/tags/${encodeURIComponent(tag)}`, null, true)

  if (release?.id) {
    release = await apiJson('PATCH', `/releases/${release.id}`, {
      tag_name: tag,
      name: title,
      body,
      prerelease: false,
    })
    console.log(`[gitee-release] Updated existing Gitee release #${release.id}`)
  } else {
    release = await apiJson('POST', '/releases', {
      tag_name: tag,
      name: title,
      body,
      target_commitish: String(process.env.RELEASE_TARGET_COMMITISH || tag).trim(),
      prerelease: false,
    })
    console.log(`[gitee-release] Created new Gitee release #${release.id}`)
  }

  const releaseId = release?.id
  if (!releaseId) {
    throw new Error('Gitee release response did not include an id')
  }

  const existingAssets = await apiJson('GET', `/releases/${releaseId}/attach_files`, null, true)
  const assetByName = new Map()
  if (Array.isArray(existingAssets)) {
    for (const item of existingAssets) {
      if (item?.name && item?.id) {
        assetByName.set(String(item.name), item.id)
      }
    }
  }

  for (const filePath of files) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Attachment not found: ${filePath}`)
    }
    const name = path.basename(filePath)
    const oldId = assetByName.get(name)
    if (oldId) {
      await apiJson('DELETE', `/releases/${releaseId}/attach_files/${oldId}`, null, true)
      console.log(`[gitee-release] Replaced old attachment: ${name}`)
    }
    await uploadAttachment(releaseId, filePath)
  }

  console.log(`[gitee-release] Done: https://gitee.com/${owner}/${repo}/releases/tag/${tag}`)
}

main().catch((err) => {
  console.error(`[gitee-release] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
