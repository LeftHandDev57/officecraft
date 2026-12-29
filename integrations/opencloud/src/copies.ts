import type { SpaceResource } from '@opencloud-eu/web-client'
import type { WebDAV } from '@opencloud-eu/web-client/webdav'

function status(error: unknown) {
  const e = error as { statusCode?: number; response?: { status?: number } }
  return e?.statusCode ?? e?.response?.status
}

async function availableName(webdav: WebDAV, space: SpaceResource, folder: string, name: string) {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const suffix = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? name : `${stem} (${i})${suffix}`
    try {
      await webdav.getFileInfo(space, { path: folder + candidate })
    } catch (error) {
      if (status(error) === 404) return candidate
      throw error
    }
  }
}

async function fingerprint(content: ArrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', content)
  return new Uint8Array(hash).join(',')
}

// Only a completed PUT gives this editor a copy it may update. SDK 8.3 sends
// If-None-Match: * on creation and If-Match when given previousEntityTag.
export function createCopyWriter(webdav: WebDAV) {
  const saved = new Map<string, { name: string; etag: string; hash: string }>()

  return async (space: SpaceResource, path: string, name: string, content: ArrayBuffer) => {
    const folder = path.slice(0, path.lastIndexOf('/') + 1) || '/'
    const prior = saved.get(name)
    const chosen = prior?.name ?? await availableName(webdav, space, folder, name)
    const target = folder + chosen
    try {
      if (prior) {
        // SDK 8.3 obtains the ETag via PROPFIND *after* PUT. An intervening
        // edit may own that tag. Verify its bytes before reusing it, then
        // use If-Match on the PUT to protect edits made after this read.
        const { body } = await webdav.getFileContents(space, { path: target }, {
          responseType: 'arraybuffer',
          noCache: true,
          headers: { 'If-Match': prior.etag }
        })
        if (await fingerprint(body) !== prior.hash) {
          saved.delete(name)
          throw new Error('The saved copy changed. Retry to save a separate copy.')
        }
      }
      const { etag } = await webdav.putFileContents(space, {
        path: target,
        content,
        ...(prior ? { previousEntityTag: prior.etag } : { overwrite: false })
      })
      // Without a verifiable version, the next save must choose a free name.
      const hash = etag && await fingerprint(content).catch(() => undefined)
      if (etag && hash) saved.set(name, { name: chosen, etag, hash })
      else saved.delete(name)
      return chosen
    } catch (error) {
      // A changed or deleted copy is no longer ours. Retry under a free name.
      const code = status(error)
      if (code === 412 || code === 404) saved.delete(name)
      throw error
    }
  }
}
