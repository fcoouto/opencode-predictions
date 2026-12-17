import plugin from "@opencode/plugin"
import type { DesktopHost, Off } from "./adapters/desktop-host.ts"
import { startDesktopPlugin } from "./desktop-plugin.ts"

const off = (conn: Connection): Off => () => conn.Disconnect()

export function createHost(ctx: WindowContext): DesktopHost {
  const { Composer, Sessions, Servers, Server, Dialog, Menu, Toast, Layout, Commands, System, App, Store } = ctx.services
  const ui = require("@opencode/ui") as unknown as DesktopHost["ui"]

  return {
    composer: {
      active: () => Composer.Active(),
      focused: () => Composer.Focused(),
      composing: () => Composer.Composing(),
      pickerOpen: () => Boolean(Composer.Picker()),
      quotable: () => Composer.Quotable(),
      directory: () => Composer.Directory(),
      text: () => Composer.Text(),
      insertText: text => Composer.InsertText(text),
      focus: () => Composer.Focus(),
      ghost: (text, kind) => {
        if (text === undefined) Composer.ClearGhostText()
        else Composer.SetGhostText(text, { kind })
      },
      onText: fn => off(Composer.TextChanged.Connect(fn)),
      onFocus: fn => off(Composer.FocusChanged.Connect(fn)),
    },
    sessions: {
      routed: () => Sessions.Routed() ?? undefined,
      onChanged: fn => off(Sessions.Changed.Connect(fn)),
      onRouted: fn => off(Sessions.RoutedChanged.Connect(() => fn())),
    },
    servers: {
      list: () => Servers.List(),
      onChanged: fn => off(Servers.Changed.Connect(fn)),
    },
    server: {
      request: (method, path, body, options) => Server.RequestAsync(method, path, body, options),
      rpc: (rpcID, method, input, options) => Server.RpcAsync(rpcID, method, input, options),
      onEvent: (prefix, server, fn) => off(Server.OnEvent(prefix, { server }).Connect(fn)),
    },
    run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
      if (signal.aborted) return Promise.reject(signal.reason)
      return new Promise<T>((resolve, reject) => {
        let settled = false
        let aborted = false
        let handle: TaskHandle | undefined
        const onAbort = () => {
          if (settled) return
          settled = true
          aborted = true
          signal.removeEventListener("abort", onAbort)
          if (handle) task.cancel(handle)
          reject(signal.reason)
        }
        signal.addEventListener("abort", onAbort, { once: true })
        handle = task.spawn(async () => {
          try {
            const value = await work()
            if (settled) return
            settled = true
            signal.removeEventListener("abort", onAbort)
            resolve(value)
          } catch (error) {
            if (settled) return
            settled = true
            signal.removeEventListener("abort", onAbort)
            reject(error)
          }
        })
        if (aborted) task.cancel(handle)
      })
    },
    dialogs: {
      anyOpen: () => Dialog.AnyOpen(),
      confirm: spec => Dialog.ConfirmAsync(spec),
      alert: spec => Dialog.AlertAsync(spec),
      select: async spec => (await Dialog.SelectAsync(spec)) ?? undefined,
      open: (id, data) => Dialog.Open(id, data),
      close: () => Dialog.Close(),
    },
    async menu(spec) {
      const items: MenuEntry[] = spec.items.map(item =>
        "separator" in item
          ? { kind: "separator" }
          : {
              kind: "item",
              id: item.id,
              title: item.label,
              ...(item.icon !== undefined ? { icon: item.icon } : {}),
              ...(item.disabled !== undefined ? { enabled: !item.disabled } : {}),
            },
      )
      return (await Menu.OpenAsync({ anchorKey: spec.anchorKey, label: spec.label, items })) ?? undefined
    },
    toast(spec) {
      const handle = Toast.Show(spec)
      return { dismiss: () => handle.Dismiss() }
    },
    layout: {
      openSettings: page => Layout.OpenSettings(page),
      focus: key => Layout.Focus(key),
    },
    keybind: commandID => Commands.Keybind(commandID) ?? undefined,
    system: {
      randomID: () => System.RandomId(),
      reveal(path) {
        try {
          System.Reveal(path)
          return true
        } catch {
          return false
        }
      },
      openPath(path) {
        try {
          return System.OpenPath(path)
        } catch {
          return false
        }
      },
      platform: App.Platform,
    },
    app: {
      version: App.Version,
      announce: message => App.Announce(message),
    },
    memory<T>(name: string, initial: T) {
      const store = Store.Memory(name, initial)
      return {
        get: () => store.Get(),
        set: (value: T) => store.Set(value),
      }
    },
    signal() {
      const s = ctx.CreateSignal()
      return {
        fire: () => s.Fire(),
        version: () => s.Version(),
      }
    },
    editor(initial) {
      const ed = ctx.CreateEditor(initial)
      return {
        text: () => ed.Text(),
        set: text => ed.SetText(text),
        onChange: fn => off(ed.Changed.Connect(fn)),
      }
    },
    ui,
  }
}

export default plugin.defineWindow(ctx => {
  const host = createHost(ctx)
  const app = startDesktopPlugin(host, {
    command: spec => ctx.AddCommand(spec),
    dialog: spec =>
      ctx.AddDialog({
        id: spec.id,
        title: spec.title,
        size: "large",
        render: (_view, props) => spec.render(props.data ?? {}) as UiNode,
      }),
  })
  ctx.Disposing.Connect(() => app.dispose())
})
