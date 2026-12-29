<template>
  <div class="officecraft-app">
    <div v-if="writes.size" class="copy-status" role="status">
      <div v-for="[name, write] in writes" :key="name">
        <template v-if="write.failed">
          {{ $gettext('Could not save %{name}. Retry before leaving.', { name }) }}
          <button type="button" :disabled="isReadOnly" @click="saveCopy(name, write.bytes)">
            {{ $gettext('Retry') }}
          </button>
        </template>
        <template v-else>{{ $gettext('Saving %{name}…', { name }) }}</template>
      </div>
    </div>
    <iframe
      ref="frame"
      class="officecraft-frame"
      :src="src"
      :title="$gettext('OfficeCraft')"
      allow="clipboard-read; clipboard-write; fullscreen"
    />
  </div>
</template>

<script setup lang="ts">
// Hosts OfficeCraft's browser build in an iframe on this same origin and talks to it through the
// bridge in officecraft/src/host.rs (`?host=parent`):
//   officecraft:ready  -> we send officecraft:open { name, bytes }
//   officecraft:save   { name, saveAs, bytes } -> the opened file (same name) is saved through
//                      AppWrapper (ETag conflict handling); any other name (Export as PDF,
//                      Save As) is written next to it in the same folder
//   officecraft:dirty  { dirty } -> guards leaving the page
//   officecraft:failed { error } -> shown as an error message
import { computed, nextTick, onBeforeUnmount, onMounted, PropType, ref, shallowReactive, unref } from 'vue'
import { Resource, SpaceResource } from '@opencloud-eu/web-client'
import { AppConfigObject, useClientService, useMessages } from '@opencloud-eu/web-pkg'
import { useGettext } from 'vue3-gettext'
import { createCopyWriter } from './copies'
import { useCopyGuard } from './copyGuard'

const props = defineProps({
  resource: { type: Object as PropType<Resource>, required: true },
  space: { type: Object as PropType<SpaceResource>, required: true },
  applicationConfig: {
    type: Object as PropType<AppConfigObject>,
    required: true,
    default: (): AppConfigObject => ({})
  },
  currentContent: { type: [ArrayBuffer, String] as PropType<ArrayBuffer | string>, required: true },
  isReadOnly: { type: Boolean, required: true },
  isDirty: { type: Boolean, required: true }
})
const emit = defineEmits(['update:currentContent', 'save', 'close'])

const { $gettext } = useGettext()
const { showMessage, showErrorMessage } = useMessages()
const clientService = useClientService()

const frame = ref<HTMLIFrameElement>()
const editorDirty = ref(false)
// A file created empty from the "New" menu: OfficeCraft names a new document itself, so its first
// ordinary save with the same extension can carry a generated name.
const createdEmpty = ref(false)

const src = computed(() => {
  const base = (props.applicationConfig?.url as string) || '/craft/officecraft/'
  const url = new URL(base, window.location.origin)
  url.searchParams.set('host', 'parent')
  return url.pathname + url.search
})

const fileName = computed(() => props.resource.name || props.resource.path.split('/').pop() || '')
const ext = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '')

function toBytes(content: ArrayBuffer | string): ArrayBuffer {
  if (content instanceof ArrayBuffer) return content
  if (!content) return new ArrayBuffer(0)
  return new TextEncoder().encode(content).buffer as ArrayBuffer
}

function post(message: Record<string, unknown>) {
  unref(frame)?.contentWindow?.postMessage(message, window.location.origin)
}

function sendFile() {
  const bytes = toBytes(props.currentContent)
  createdEmpty.value = bytes.byteLength === 0
  // Structured clone copies the buffer; AppWrapper keeps its own as the saved state.
  post({ type: 'officecraft:open', name: fileName.value, bytes })
}

// The bridge reports an editor save as soon as it hands us the bytes. Keep the
// latest snapshot per name until WebDAV confirms it, independently of editorDirty.
const writeCopy = createCopyWriter(clientService.webdav)
const writes = shallowReactive(new Map<string, { bytes: ArrayBuffer; failed: boolean }>())

async function saveCopy(name: string, bytes: ArrayBuffer) {
  const previous = writes.get(name)
  writes.set(name, { bytes, failed: false })
  if (previous && !previous.failed) return // The active writer will pick up the newer snapshot.

  for (let write = writes.get(name); write; write = writes.get(name)) {
    try {
      if (props.isReadOnly) throw new Error($gettext('This file is read-only'))
      const chosen = await writeCopy(props.space, props.resource.path, name, write.bytes)
      if (writes.get(name) !== write) continue
      writes.delete(name)
      showMessage({ title: $gettext('Saved %{name} next to %{file}', { name: chosen, file: fileName.value }) })
    } catch (error) {
      if (writes.get(name) !== write) continue
      writes.set(name, { ...write, failed: true })
      showErrorMessage({ title: $gettext('Could not save %{name}', { name }), errors: [error as Error] })
      return
    }
  }
}

useCopyGuard(() => !writes.size || window.confirm($gettext(
  'Leaving now may lose changes to %{names}. Cancel to wait or retry. Leave anyway?',
  { names: [...writes.keys()].join(', ') }
)))

async function onSave(name: string, bytes: ArrayBuffer, saveAs: boolean) {
  if (props.isReadOnly) {
    showErrorMessage({ title: $gettext('This file is read-only'), errors: [] })
    return
  }
  const own = fileName.value
  // AppWrapper already knows the original resource. Only a new name goes
  // through the SDK's URL joiner, which falls back to the root on a line break.
  if (name !== own && (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
      /[/\\\x00-\x1f\x7f\u2028\u2029]/.test(name))) {
    showErrorMessage({ title: $gettext('Choose a filename without a folder path or control characters'), errors: [] })
    return
  }
  const firstSave = unref(createdEmpty) && ext(name) === ext(own)
  // After Save As, subsequent ordinary saves of that name belong to the copy.
  if (firstSave) createdEmpty.value = false
  const sameFile = name === own || (firstSave && !saveAs)
  try {
    if (sameFile) {
      emit('update:currentContent', bytes)
      await nextTick()
      emit('save')
    } else {
      await saveCopy(name, bytes)
    }
  } catch (e) {
    console.error(e)
    showErrorMessage({ title: $gettext('Could not save %{name}', { name }), errors: [e as Error] })
  }
}

async function onMessage(event: MessageEvent) {
  if (event.origin !== window.location.origin || event.source !== unref(frame)?.contentWindow) return
  const m = event.data
  if (!m || typeof m.type !== 'string' || !m.type.startsWith('officecraft:')) return
  switch (m.type) {
    case 'officecraft:ready':
      sendFile()
      break
    case 'officecraft:save':
      await onSave(m.name ?? (m.saveAs ? '' : fileName.value), m.bytes as ArrayBuffer, m.saveAs === true)
      break
    case 'officecraft:dirty':
      editorDirty.value = !!m.dirty
      break
    case 'officecraft:failed':
      showErrorMessage({ title: $gettext('OfficeCraft could not start'), errors: [new Error(m.error || '')] })
      break
  }
}

function guardUnload(e: BeforeUnloadEvent) {
  if (unref(editorDirty) || writes.size) {
    e.preventDefault()
    e.returnValue = ''
  }
}

// OpenCloud's top-bar Save button can't work for this app and stays greyed out: AppWrapper enables
// it only when the content it holds differs from the file, and OfficeCraft hands content over only
// when it saves itself. Marking the file dirty without the real bytes would let AppWrapper's
// "Unsaved changes" dialog write stale content, so the button is hidden instead (OfficeCraft has
// its own Save, and Ctrl+S works inside it). Newer OpenCloud web versions let an app register a
// "flush content" hook (`onRegister:onFlushContentCallback`) that AppWrapper awaits before it saves,
// which would make a real button possible: re-check after an OpenCloud upgrade.
const hideSave = document.createElement('style')
hideSave.setAttribute('data-officecraft', 'hide-save')
hideSave.textContent = '#app-save-action{display:none !important}'

// Ctrl/Cmd+S with the focus outside the frame (the top bar, say) asks OfficeCraft to save, instead
// of the browser's "Save page as". Inside the frame the keystroke never reaches this page. (A
// keystroke made up here is ignored by the frame once it has lost focus, so the frame is asked.)
function onPageKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    post({ type: 'officecraft:save-request' })
  }
}

onMounted(() => {
  window.addEventListener('message', onMessage)
  window.addEventListener('beforeunload', guardUnload)
  window.addEventListener('keydown', onPageKey)
  document.head.appendChild(hideSave)
})
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  window.removeEventListener('beforeunload', guardUnload)
  window.removeEventListener('keydown', onPageKey)
  hideSave.remove()
})
</script>

<style scoped>
.officecraft-app {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.copy-status {
  padding: 0.5rem 1rem;
  overflow-wrap: anywhere;
}
.copy-status button {
  margin-inline-start: 0.5rem;
  text-decoration: underline;
  cursor: pointer;
}
.officecraft-frame {
  flex: 1;
  min-height: 0;
  width: 100%;
  height: 100%;
  border: 0;
}
</style>
