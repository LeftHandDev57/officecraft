import { Component, defineComponent, h, inject, InjectionKey, onBeforeUnmount, provide, Ref, shallowRef } from 'vue'

const guardKey: InjectionKey<Ref<(() => boolean) | undefined>> = Symbol('copyGuard')

// AppWrapper removes its toolbar in its own leave guard. Ask first, on the route
// component, so cancelling navigation leaves the original editor intact.
export function guardCopyWrites(wrapper: Component) {
  return defineComponent({
    setup() {
      const confirmLeave = shallowRef<() => boolean>()
      provide(guardKey, confirmLeave)
      return { confirmLeave }
    },
    beforeRouteLeave() {
      return this.confirmLeave?.()
    },
    beforeRouteUpdate(to, from) {
      if (to.path !== from.path || to.query.fileId !== from.query.fileId) {
        return this.confirmLeave?.()
      }
    },
    render: () => h(wrapper)
  })
}

export function useCopyGuard(confirmLeave: () => boolean) {
  const guard = inject(guardKey)!
  guard.value = confirmLeave
  onBeforeUnmount(() => { guard.value = undefined })
}
