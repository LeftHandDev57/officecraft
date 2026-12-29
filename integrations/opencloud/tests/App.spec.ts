import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import type { SpaceResource } from '@opencloud-eu/web-client'
import App from '../src/App.vue'
import { guardCopyWrites } from '../src/copyGuard'

const { webdav, messages } = vi.hoisted(() => ({
  webdav: { getFileInfo: vi.fn(), getFileContents: vi.fn(), putFileContents: vi.fn() },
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
  webdav.getFileContents.mockReset().mockResolvedValue({ body: bytes(1) })
  webdav.putFileContents.mockReset().mockResolvedValue({ etag: '"v1"' })
})
afterEach(() => vi.unstubAllGlobals())

async function editor({ empty = false, readOnly = false, original = 'Draft.docx' } = {}) {
  const events: unknown[] = []
  const wrapper = guardCopyWrites({
    render: () => h(App, {
      resource: { id: 'file', name: original, path: '/folder/' + original },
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
  const save = (name: string, value: number, saveAs = true) =>
    send({ type: 'officecraft:save', name, bytes: bytes(value), saveAs })
  send({ type: 'officecraft:ready' })
  async function settled() {
    await nextTick()
    await vi.waitFor(() => expect(root.textContent).not.toContain('Saving '), { interval: 5 })
  }
  return { root, router, send, save, events, settled }
}

test('failed creation stays guarded and Retry checks the name again with the same bytes', async () => {
  const { root, save, send, router, events, settled } = await editor()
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
  await settled()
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
  await settled()
  expect(webdav.putFileContents).toHaveBeenLastCalledWith(expect.anything(), {
    path: '/folder/Draft (2).pdf', content: bytes(1), overwrite: false
  })
  expect(guarded()).toBe(false)
  expect(root.querySelector('[role=status]')).toBeNull()
  await router.push('/files')
  expect(router.currentRoute.value.path).toBe('/files')
})

test('a newer save cannot finish ahead of an older PUT or report stale success', async () => {
  const { save, settled } = await editor()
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
  await settled()
  expect(webdav.putFileContents).toHaveBeenLastCalledWith(expect.anything(), {
    path: '/folder/Draft.pdf', content: bytes(2), previousEntityTag: '"v1"'
  })
  expect(messages.showMessage).toHaveBeenCalledOnce()
  expect(guarded()).toBe(false)
})

test('a failed first upload does not strand a queued save or clear another failure', async () => {
  const { save, root, settled } = await editor()
  const first = deferredPut()
  save('Draft.pdf', 1)
  await flush()
  save('Draft.pdf', 2)
  webdav.putFileContents.mockRejectedValueOnce(new Error('Offline'))
  save('Other.docx', 3)
  await flush()
  first.reject(new Error('Offline'))
  await settled()
  expect(webdav.putFileContents).toHaveBeenLastCalledWith(expect.anything(), {
    path: '/folder/Draft.pdf', content: bytes(2), overwrite: false
  })
  expect(messages.showMessage).toHaveBeenCalledOnce()
  expect(messages.showErrorMessage).toHaveBeenCalledOnce()
  expect(root.textContent).toContain('Other.docx')
  expect(guarded()).toBe(true)
  save('Other.docx', 4)
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1].content).toEqual(bytes(4))
  expect(guarded()).toBe(false)
})

test('a preexisting sibling is skipped and updates use the last successful ETag', async () => {
  const { save, root, settled } = await editor()
  webdav.getFileInfo.mockResolvedValueOnce({}).mockRejectedValueOnce({ response: { status: 404 } })
  save('Draft.pdf', 1)
  await settled()
  const path = '/folder/Draft (2).pdf'
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({ path, content: bytes(1), overwrite: false })
  webdav.putFileContents.mockRejectedValueOnce(new Error('Offline'))
  save('Draft.pdf', 2)
  await settled()
  expect(guarded()).toBe(true)
  webdav.putFileContents.mockResolvedValueOnce({ etag: '"v2"' })
  root.querySelector('button')!.click()
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({ path, content: bytes(2), previousEntityTag: '"v1"' })
  webdav.getFileContents.mockResolvedValueOnce({ body: bytes(2) })
  save('Draft.pdf', 3)
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({ path, content: bytes(3), previousEntityTag: '"v2"' })
  expect(webdav.getFileInfo).toHaveBeenCalledTimes(2)
})

test('a conflicted latest save stays unsaved and Retry preserves the external edit', async () => {
  const { save, root, settled } = await editor()
  const first = deferredPut()
  save('Draft.pdf', 1)
  await flush()
  save('Draft.pdf', 2)
  webdav.putFileContents.mockRejectedValueOnce({ response: { status: 412 } })
  first.resolve({ etag: '"v1"' })
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1].previousEntityTag).toBe('"v1"')
  expect(guarded()).toBe(true)
  expect(messages.showMessage).not.toHaveBeenCalled()
  expect(messages.showErrorMessage).toHaveBeenCalledOnce()

  webdav.getFileInfo.mockResolvedValueOnce({ etag: '"external"' })
  root.querySelector('button')!.click()
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({
    path: '/folder/Draft (2).pdf', content: bytes(2), overwrite: false
  })
  expect(guarded()).toBe(false)
})

test('the SDK metadata read after PUT can see an external edit even before the next save', async () => {
  const { root, save, settled } = await editor()
  // A different writer replaced bytes(1) between our PUT and the SDK's PROPFIND.
  webdav.putFileContents.mockResolvedValueOnce({ etag: '"external"' })
  save('Draft.pdf', 1)
  await settled()
  webdav.getFileContents.mockResolvedValueOnce({ body: bytes(99) })
  save('Draft.pdf', 2)
  await settled()
  expect(webdav.getFileContents).toHaveBeenCalledWith(expect.anything(), { path: '/folder/Draft.pdf' }, {
    responseType: 'arraybuffer', noCache: true, headers: { 'If-Match': '"external"' }
  })
  expect(webdav.putFileContents).toHaveBeenCalledOnce()
  expect(messages.showMessage).toHaveBeenCalledOnce()
  expect(guarded()).toBe(true)
  webdav.getFileInfo.mockResolvedValueOnce({ etag: '"external"' })
  root.querySelector('button')!.click()
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({
    path: '/folder/Draft (2).pdf', content: bytes(2), overwrite: false
  })
  expect(guarded()).toBe(false)
})

test('a missing ETag requires a fresh sibling on the next save', async () => {
  const { save, settled } = await editor()
  webdav.putFileContents.mockResolvedValueOnce({})
  save('Draft.pdf', 1)
  await settled()
  webdav.getFileInfo.mockResolvedValueOnce({})
  save('Draft.pdf', 2)
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({
    path: '/folder/Draft (2).pdf', content: bytes(2), overwrite: false
  })
  expect(webdav.getFileContents).not.toHaveBeenCalled()
})

test('a deleted copy can be recreated on retry without an unconditional overwrite', async () => {
  const { save, root, settled } = await editor()
  save('Draft.pdf', 1)
  await settled()
  webdav.getFileContents.mockRejectedValueOnce({ statusCode: 404 })
  save('Draft.pdf', 2)
  await settled()
  expect(guarded()).toBe(true)
  expect(webdav.putFileContents).toHaveBeenCalledOnce()
  root.querySelector('button')!.click()
  await settled()
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({
    path: '/folder/Draft.pdf', content: bytes(2), overwrite: false
  })
  expect(guarded()).toBe(false)
})

test('a blank document can explicitly Save As a sibling and keep saving that copy', async () => {
  const { save, events, settled } = await editor({ empty: true })
  save('Proposal.docx', 1)
  await settled()
  save('Proposal.docx', 2, false)
  await settled()
  expect(events).toEqual([])
  expect(webdav.putFileContents.mock.lastCall![1]).toEqual({
    path: '/folder/Proposal.docx', content: bytes(2), previousEntityTag: '"v1"'
  })
})

test('an exact original name stays with AppWrapper even if unsuitable for a new DAV path', async () => {
  const original = 'Line\nbreak.docx'
  const { save, events } = await editor({ original })
  save(original, 1, false)
  await nextTick()
  expect(events).toEqual([bytes(1), 'save'])
  expect(webdav.getFileInfo).not.toHaveBeenCalled()
  expect(webdav.putFileContents).not.toHaveBeenCalled()
})

test('invalid save names never reach WebDAV or AppWrapper', async () => {
  const { save, events, settled } = await editor({ empty: true })
  const invalid = [
    '../file.docx', 'folder/file.pdf', 'folder\\file.pdf', '.', '..', '', 'a\0b',
    'bad\nname.docx', 'bad\rname.docx', 'bad\u2028name.docx', 'bad\u2029name.docx'
  ]
  for (const name of invalid) save(name, 1)
  await settled()
  expect(messages.showErrorMessage).toHaveBeenCalledTimes(invalid.length)
  expect(webdav.getFileInfo).not.toHaveBeenCalled()
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  expect(events).toEqual([])
})

test('an inconclusive lookup never authorizes a PUT', async () => {
  const { save, settled } = await editor()
  webdav.getFileInfo.mockRejectedValueOnce({ statusCode: 403 })
  save('Draft.pdf', 1)
  await settled()
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  expect(guarded()).toBe(true)
})

test('original and first same-extension blank saves go only to AppWrapper', async () => {
  const { send, save, events, settled } = await editor({ empty: true })
  save('Untitled.DOCX', 1, false)
  await nextTick()
  save('Draft.docx', 2)
  await nextTick()
  expect(events).toEqual([bytes(1), 'save', bytes(2), 'save'])
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  send({ type: 'officecraft:dirty', dirty: true })
  save('Draft.pdf', 3)
  await settled()
  expect(guarded()).toBe(true)
  send({ type: 'officecraft:dirty', dirty: false })
  expect(guarded()).toBe(false)
})

test('foreign messages and read-only saves never write', async () => {
  const { send, save, events, settled } = await editor({ readOnly: true })
  const message = { type: 'officecraft:save', name: 'Draft.pdf', bytes: bytes(1) }
  send(message, 'https://unrelated.invalid')
  send(message, location.origin, window)
  expect(messages.showErrorMessage).not.toHaveBeenCalled()
  save('Draft.docx', 1)
  save('Draft.pdf', 2)
  await settled()
  expect(messages.showErrorMessage).toHaveBeenCalledTimes(2)
  expect(events).toEqual([])
  expect(webdav.getFileInfo).not.toHaveBeenCalled()
  expect(webdav.putFileContents).not.toHaveBeenCalled()
  expect(guarded()).toBe(false)
})
