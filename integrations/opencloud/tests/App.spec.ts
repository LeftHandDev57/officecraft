import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import type { SpaceResource } from '@opencloud-eu/web-client'
import App from '../src/App.vue'
import { guardCopyWrites } from '../src/copyGuard'

const { webdav, messages } = vi.hoisted(() => ({
  webdav: { getFileInfo: vi.fn(), putFileContents: vi.fn() },
  messages: { showMessage: vi.fn(), showErrorMessage: vi.fn() }
}))
vi.mock('@opencloud-eu/web-pkg', () => ({
  useClientService: () => ({ webdav }),
  useMessages: () => messages
}))
vi.mock('vue3-gettext', () => ({
  useGettext: () => ({
    $gettext: (text: string, args: Record<string, string>) =>
      text.replace(/%\{(\w+)\}/g, (_, key) => args[key])
  })
}))

const bytes = (value: number) => Uint8Array.of(value).buffer
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))
const guarded = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

function deferredPut() {
  let resolve!: (file: { etag: string }) => void
  let reject!: (error: Error) => void
  const promise = new Promise<{ etag: string }>((ok, fail) => { resolve = ok; reject = fail })
  webdav.putFileContents.mockImplementationOnce(() => promise)
  return { resolve, reject }
}

beforeEach(() => {
  webdav.getFileInfo.mockReset().mockRejectedValue({ statusCode: 404 })
  webdav.putFileContents.mockReset().mockResolvedValue({ etag: '"v1"' })
})
afterEach(() => vi.unstubAllGlobals())

async function editor({ empty = false, readOnly = false } = {}) {
  const events: unknown[] = []
  const wrapper = guardCopyWrites({
    render: () => h(App, {
      resource: { id: 'file', name: 'Draft.docx', path: '/folder/Draft.docx' },
      space: { id: 'test' } as SpaceResource,
      applicationConfig: {},
      currentContent: empty ? new ArrayBuffer(0) : bytes(0),
      isReadOnly: readOnly,
      isDirty: false,
      'onUpdate:currentContent': (value: ArrayBuffer) => events.push(value),
      onSave: () => events.push('save')
    })
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/edit/:id', component: wrapper },
      { path: '/files', component: { render: () => null } }
    ]
  })
  await router.push('/edit/draft')
  const app = createApp(RouterView).use(router)
  // Detached DOM and a synthetic frame. No requests to an editor or drive.
  const root = document.createElement('div')
  app.mount(root)
  onTestFinished(() => app.unmount())
  const frame = root.querySelector('iframe')!
  const source = { postMessage: vi.fn() } as unknown as Window
  Object.defineProperty(frame, 'contentWindow', { value: source })
  const send = (data: object, origin = location.origin, sender = source) =>
    window.dispatchEvent(new MessageEvent('message', { origin, source: sender, data }))
  const save = (name: string, value: number) =>
    send({ type: 'officecraft:save', name, bytes: bytes(value), saveAs: true })
  send({ type: 'officecraft:ready' })
  return { root, router, send, save, events }
}

test('failed creation stays guarded and Retry checks the name again with the same bytes', async () => {
  const { root, save, send, router, events } = await editor()
  const confirm = vi.fn(() => false)
  vi.stubGlobal('confirm', confirm)
  const first = deferredPut()
  save('Draft.pdf', 1)
  send({ type: 'officecraft:dirty', dirty: false })
  await flush()
  expect(guarded()).toBe(true)
  expect(root.textContent).toContain('Saving Draft.pdf')
  await router.push('/files')
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Draft.pdf'))
  expect(router.currentRoute.value.path).toBe('/edit/draft')

  first.reject(new Error('Offline'))
  await flush()
  expect(guarded()).toBe(true)
  expect(messages.showMessage).not.toHaveBeenCalled()
  expect(messages.showErrorMessage).toHaveBeenCalledOnce()
  expect(root.textContent).toContain('Retry')
  send({ type: 'officecraft:save', name: 'Draft.docx', bytes: bytes(2), saveAs: false })
  await nextTick()
  expect(guarded()).toBe(true)
  expect(events).toEqual([bytes(2), 'save'])
  expect(webdav.putFileContents).toHaveBeenCalledOnce()
  await router.push('/edit/other')
  expect(router.currentRoute.value.path).toBe('/edit/draft')

  webdav.getFileInfo.mockResolvedValueOnce({ etag: '"someone-else"' })
  root.querySelector('button')!.click()
  await flush()
  expect(webdav.putFileContents).toHaveBeenLastCalledWith(expect.anything(), {
    path: '/folder/Draft (2).pdf', content: bytes(1), overwrite: false
  })
  expect(guarded()).toBe(false)
  expect(root.querySelector('[role=status]')).toBeNull()
  await router.push('/files')
  expect(router.currentRoute.value.path).toBe('/files')
})

test('a newer save cannot finish ahead of an older PUT or report stale success', async () => {
  const { save } = await editor()
  const older = deferredPut()
  const newer = deferredPut()
  save('Draft.pdf', 1)
  save('Draft.pdf', 2)
  await flush()
  expect(webdav.putFileContents).toHaveBeenCalledTimes(1)
  expect(webdav.putFileContents.mock.calls[0][1].content).toEqual(bytes(1))
  newer.resolve({ etag: '"v2"' })
  await flush()
  expect(guarded()).toBe(true)
  expect(messages.showMessage).not.toHaveBeenCalled()
  older.resolve({ etag: '"v1"' })
  await flush()
  expect(webdav.putFileContents).toHaveBeenLastCalledWith(expect.anything(), {
    path: '/folder/Draft.pdf', content: bytes(2), previousEntityTag: '"v1"'
  })
  expect(messages.showMessage).toHaveBeenCalledOnce()
  expect(guarded()).toBe(false)
})

test('a failed first upload does not strand a queued save or clear another failure', async () => {
  const { save, root } = await editor()
  const first = deferredPut()
  save('Draft.pdf', 1)
  await flush()
  save('Draft.pdf', 2)
  webdav.putFileContents.mockRejectedValueOnce(new Error('Offline'))
  save('Other.docx', 3)
  await flush()
  first.reject(new Error('Offline'))
  await flush()
  expect(webdav.putFileContents).toHaveBeenLastCalledWith(expect.anything(), {
    path: '/folder/Draft.pdf', content: bytes(2), overwrite: false
  })
  expect(messages.showMessage).toHaveBeenCalledOnce()
  expect(messages.showErrorMessage).toHaveBeenCalledOnce()
  expect(root.textContent).toContain('Other.docx')
  expect(guarded()).toBe(true)
  save('Other.docx', 4)
  await flush()
  expect(webdav.putFileContents.mock.lastCall![1].content).toEqual(bytes(4))
  expect(guarded()).toBe(false)
})

test('a preexisting sibling is skipped and updates use the last successful ETag', async () => {
  const { save, root } = await editor()
  webdav.getFileInfo.mockResolvedValueOnce({}).mockRejectedValueOnce({ response: { status: 404 } })
  save('Draft.pdf', 1)
  await flush()
  const path = '/folder/Draft (2).pdf'
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({ path, content: bytes(1), overwrite: false })
  webdav.putFileContents.mockRejectedValueOnce(new Error('Offline'))
  save('Draft.pdf', 2)
  await flush()
  expect(guarded()).toBe(true)
  webdav.putFileContents.mockResolvedValueOnce({ etag: '"v2"' })
  root.querySelector('button')!.click()
  await flush()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({ path, content: bytes(2), previousEntityTag: '"v1"' })
  save('Draft.pdf', 3)
  await flush()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({ path, content: bytes(3), previousEntityTag: '"v2"' })
  expect(webdav.getFileInfo).toHaveBeenCalledTimes(2)
})

test('a conflicted latest save stays unsaved and Retry preserves the external edit', async () => {
  const { save, root } = await editor()
  const first = deferredPut()
  save('Draft.pdf', 1)
  await flush()
  save('Draft.pdf', 2)
  webdav.putFileContents.mockRejectedValueOnce({ response: { status: 412 } })
  first.resolve({ etag: '"v1"' })
  await flush()
  expect(webdav.putFileContents.mock.lastCall![1].previousEntityTag).toBe('"v1"')
  expect(guarded()).toBe(true)
  expect(messages.showMessage).not.toHaveBeenCalled()
  expect(messages.showErrorMessage).toHaveBeenCalledOnce()

  webdav.getFileInfo.mockResolvedValueOnce({ etag: '"external"' })
  root.querySelector('button')!.click()
  await flush()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({
    path: '/folder/Draft (2).pdf', content: bytes(2), overwrite: false
  })
  expect(guarded()).toBe(false)
})

test('an inconclusive lookup never authorizes a PUT', async () => {
  const { save } = await editor()
  webdav.getFileInfo.mockRejectedValueOnce({ statusCode: 403 })
  save('Draft.pdf', 1)
  await flush()
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  expect(guarded()).toBe(true)
})

test('original and first same-extension blank saves go only to AppWrapper', async () => {
  const { send, save, events } = await editor({ empty: true })
  save('Untitled.DOCX', 1)
  await nextTick()
  save('Draft.docx', 2)
  await nextTick()
  expect(events).toEqual([bytes(1), 'save', bytes(2), 'save'])
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  send({ type: 'officecraft:dirty', dirty: true })
  save('Draft.pdf', 3)
  await flush()
  expect(guarded()).toBe(true)
  send({ type: 'officecraft:dirty', dirty: false })
  expect(guarded()).toBe(false)
})

test('foreign messages and read-only saves never write', async () => {
  const { send, save, events } = await editor({ readOnly: true })
  const message = { type: 'officecraft:save', name: 'Draft.pdf', bytes: bytes(1) }
  send(message, 'https://unrelated.invalid')
  send(message, location.origin, window)
  expect(messages.showErrorMessage).not.toHaveBeenCalled()
  save('Draft.docx', 1)
  save('Draft.pdf', 2)
  await flush()
  expect(messages.showErrorMessage).toHaveBeenCalledTimes(2)
  expect(events).toEqual([])
  expect(webdav.getFileInfo).not.toHaveBeenCalled()
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  expect(guarded()).toBe(false)
})
