import type { DesktopHost, Off } from "./adapters/desktop-host.ts"
import { callRpc, onProgress } from "./adapters/desktop-rpc.ts"
import { createSessionState } from "./adapters/desktop-session.ts"
import { createDesktopAdapter } from "./adapters/desktop.ts"
import { startClient, type ClientMemory } from "./client.ts"
import { configurationNotice, feedbackRevision, pluginVersion, type Notice, type Reply, type Status } from "./feedback.ts"
import { registerSetupGUI } from "./setup-gui.ts"

const statusDialogID = "prediction-status"
const statusDialogTitle = "Prediction status and preview"
const requestShortcutCommandID = "opencode-predictions.request-shortcut"
const toastDurationSeconds = 8

export type DesktopPluginRegister = {
  command(spec: {
    id: string
    title: string
    group?: string
    keywords?: string
    bind?: string
    editable?: boolean
    hidden?: boolean
    run(): unknown
  }): void
  dialog(spec: {
    id: string
    title: string
    render(data: Record<string, unknown>): unknown
  }): void
  page(spec: {
    id: string
    title: string
    icon: string
    entries: { id: string; title: string; description?: string; keywords?: string }[]
    render(view: { Memo(key: string, version: string, build: () => unknown): unknown }, props: { target?: string }): unknown
  }): void
}

/** Wires the host-independent prediction client, session state, adapter, commands and status dialog. */
export function startDesktopPlugin(
  host: DesktopHost,
  register: DesktopPluginRegister,
): { dispose(): void } {
  let disposed = false
  let eventSuppress = false
  let statusTechnical = false
  let errorToast: { dismiss(): void } | undefined

  const sessionHost: DesktopHost = {
    ...host,
    server: {
      ...host.server,
      onEvent: (prefix, server, fn) =>
        host.server.onEvent(prefix, server, event => {
          const prev = eventSuppress
          if (event.type === "config.updated" || event.type === "plugin.updated") {
            eventSuppress = true
          }
          try {
            fn(event)
          } finally {
            eventSuppress = prev
          }
        }),
    },
  }

  const adapter = createDesktopAdapter(host)
  const sessionState = createSessionState(sessionHost)
  const statusSignal = host.signal()

  const box = host.memory<ClientMemory>("prediction-lifecycle", { mounted: false, suppressed: [] })
  const memoryState: ClientMemory = {
    get mounted() {
      return box.get().mounted
    },
    get suppressed() {
      return box.get().suppressed
    },
    get current() {
      return box.get().current
    },
  }
  const memory: readonly [ClientMemory, (mutation: (draft: ClientMemory) => void) => void] = [
    memoryState,
    mutate => {
      const current = box.get()
      const copy: ClientMemory = {
        mounted: current.mounted,
        suppressed: [...current.suppressed],
        ...(current.current !== undefined ? { current: current.current } : {}),
      }
      mutate(copy)
      box.set(copy)
    },
  ]

  const visitListeners = new Set<() => void>()
  const onSetupVisit = (fn: () => void): Off => {
    visitListeners.add(fn)
    return () => visitListeners.delete(fn)
  }
  const openPredictionsSettings = () => {
    if (disposed) return
    for (const fn of [...visitListeners]) fn()
    host.layout.openSettings("predictions")
  }

  const clearNotice = () => {
    errorToast?.dismiss()
    errorToast = undefined
  }

  const client = startClient({
    memory,
    scope: () => sessionState.scope(),
    randomID: () => host.system.randomID(),
    state: () => sessionState.state(adapter.read(), adapter.eligible()),
    status: async signal => {
      const target = sessionState.target()
      if (!target) throw new Error("No location selected")
      return await callRpc<Status>(host, "status", {}, {
        server: target.server,
        directory: target.directory,
        signal,
      })
    },
    predict: async (state, requestID, signal, notice, manual, escalation) => {
      const routed = host.sessions.routed()
      const target = sessionState.target()
      if (
        !routed ||
        !target ||
        routed.id !== state.sessionID ||
        routed.serverId !== target.server ||
        routed.directory !== target.directory
      ) {
        return { reason: "stale" }
      }
      const stop = onProgress(host, target.server, data => {
        if (data.requestID === requestID && data.sessionID === state.sessionID) {
          notice(data.message, data.notice as Notice | undefined, data.modelName)
        }
      })
      try {
        return await callRpc<Reply>(
          host,
          "predict",
          {
            sessionID: state.sessionID,
            completion: state.completion,
            requestID,
            ...(manual ? { manual: true } : {}),
            ...(escalation ? { escalation } : {}),
          },
          { server: target.server, directory: target.directory, signal },
        )
      } finally {
        stop()
      }
    },
    paint: text => adapter.paint(text),
    hint: available => {
      const keys = available && sessionState.replyCompleted()
        ? host.keybind(requestShortcutCommandID)
        : undefined
      adapter.hint(keys)
    },
    insert: text => adapter.insert(text),
    communicate: value => adapter.communicate(value),
    focus: () => host.composer.focus(),
    show: notice => {
      if (disposed) return
      const actionable = notice.severity !== "info"
      if (actionable) clearNotice()
      const toast = host.toast({
        title: notice.title,
        description: notice.message,
        variant: notice.severity === "error" ? "error" : "default",
        persistent: !!notice.persistent,
        duration: toastDurationSeconds,
        ...(actionable
          ? {
              actions: [
                configurationNotice(notice)
                  ? { label: "Open Predictions Setup", run: openPredictionsSettings }
                  : { label: "Open prediction status", run: () => { void client.status() } },
              ],
            }
          : {}),
      })
      if (actionable) errorToast = toast
    },
    clearNotice,
    openStatus: view => {
      if (disposed) return
      statusTechnical = false
      host.dialogs.open(statusDialogID, { summary: view.summary, details: view.details })
    },
    diagnostics: () => ({
      host: "Desktop",
      hostVersion: host.app.version,
      clientVersion: pluginVersion,
      feedbackRevision,
      composerEligible: adapter.eligible(),
    }),
  })

  const stopInvalidate = sessionState.onInvalidate(() => {
    if (disposed) return
    client.invalidate(eventSuppress ? { suppressAutomatic: true } : undefined)
  })

  const stopSetup = registerSetupGUI(
    host,
    register,
    () => sessionState.target(),
    () => {
      if (!disposed) void client.status()
    },
    sessionState.onInvalidate,
    onSetupVisit,
  )

  register.dialog({
    id: statusDialogID,
    title: statusDialogTitle,
    render: data => {
      statusSignal.version()
      const summary = typeof data.summary === "string" ? data.summary : ""
      const details = typeof data.details === "string" ? data.details : ""
      const ui = host.ui
      return ui.col({ w: "full", h: "full", pad: 16, gap: 12 }, [
        ui.dialogHeader({ title: statusDialogTitle }),
        ui.col({ grow: 1, minH: 0, shrink: true, scrollY: true }, [
          ui.text(statusTechnical ? details : summary, { wrap: true, selectable: true, size: 13 }),
        ]),
        ui.row({ justify: "end", gap: 8 }, [
          ui.button({ text: "Close", variant: "ghost", onPress: () => host.dialogs.close() }),
          ui.button({
            text: "Predictions Setup",
            variant: "neutral",
            onPress: () => {
              host.dialogs.close()
              openPredictionsSettings()
            },
          }),
          ui.button({
            text: statusTechnical ? "Status summary" : "Technical details",
            variant: "contrast",
            onPress: () => {
              statusTechnical = !statusTechnical
              statusSignal.fire()
            },
          }),
        ]),
      ])
    },
  })

  const accept = () => (!disposed && adapter.canAccept() && client.accept() ? undefined : false)
  register.command({
    id: "accept",
    title: "Accept prompt prediction",
    bind: "tab",
    editable: true,
    hidden: true,
    run: accept,
  })
  register.command({
    id: "accept-right",
    title: "Accept prompt prediction (Right Arrow)",
    bind: "right",
    editable: true,
    hidden: true,
    run: accept,
  })
  register.command({
    id: "request",
    title: "Predict next prompt",
    group: "Predictions",
    run: () => {
      if (!disposed) client.request()
    },
  })
  register.command({
    id: "request-shortcut",
    title: "Predict next prompt",
    bind: "alt+shift+p",
    editable: true,
    hidden: true,
    run: () => (disposed ? false : client.requestFromShortcut()),
  })
  register.command({
    id: "status",
    title: "Prediction status and preview",
    group: "Predictions",
    run: () => {
      if (!disposed) return client.status()
    },
  })
  register.command({
    id: "setup",
    title: "Predictions Setup",
    group: "Predictions",
    keywords: "settings configure models",
    run: openPredictionsSettings,
  })

  return {
    dispose() {
      if (disposed) return
      disposed = true
      stopSetup()
      visitListeners.clear()
      stopInvalidate()
      client.dispose()
      sessionState.dispose()
      adapter.dispose()
      clearNotice()
    },
  }
}
