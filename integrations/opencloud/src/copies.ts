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

// Only a completed PUT gives this editor a copy it may update. SDK 8.3 sends
// If-None-Match: * on creation and If-Match when given previousEntityTag.
export function createCopyWriter(webdav: WebDAV) {
  const saved = new Map<string, { name: string; etag: string }>()

  return async (space: SpaceResource, path: string, name: string, content: ArrayBuffer) => {
    const folder = path.slice(0, path.lastIndexOf('/') + 1) || '/'
    const prior = saved.get(name)
    const chosen = prior?.name ?? await availableName(webdav, space, folder, name)
    try {
      const { etag } = await webdav.putFileContents(space, {
        path: folder + chosen,
        content,
        ...(prior ? { previousEntityTag: prior.etag } : { overwrite: false })
      })
      if (etag) saved.set(name, { name: chosen, etag })
      else saved.delete(name)
      return chosen
    } catch (error) {
      // A changed copy no longer belongs to us. Retry under a free name.
      if (status(error) === 412) saved.delete(name)
      throw error
    }
  }
}
