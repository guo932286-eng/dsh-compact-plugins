      function removeStyle() {
        if (typeof document === 'undefined') return
        const el = document.getElementById(STYLE_ID)
        if (el) el.remove()
      }

      function apply(ctx) {
        if (!ctx || !ctx.slots) return
        const disposeHandle = (handle) => {
          if (typeof handle === 'function') handle()
          else if (handle && typeof handle.dispose === 'function') handle.dispose()
        }
        const register = () =>
          ctx.slots.register(
            { name: 'settings.section', id: NS, order: UI_PRESET.order, label: () => UI_PRESET.sectionLabel },
            WorkfishCompactSection
          )
        const mount = () => {
          const inj = ctx.slots.inject('settings.section', register, `${NS}: settings section`)
          return () => {
            disposeHandle(inj)
            removeStyle()
          }
        }
        if (typeof ctx.effect === 'function') {
          ctx.effect(mount, `${NS}: settings section`)
        } else {
          const cleanup = mount()
          try { if (typeof ctx.on === 'function') ctx.on('dispose', cleanup) } catch {}
          return cleanup
        }
      }

      exports.apply = apply
      exports.inject = inject
      exports[UI_PRESET.sectionName] = WorkfishCompactSection
      exports.sectionId = NS
      exports.order = UI_PRESET.order
      exports.inertProps = inertProps
      exports.CommaListInput = CommaListInput
      return module.exports
    },
  })
})()

