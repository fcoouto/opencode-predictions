import type { DesktopHost, Off } from "./adapters/desktop-host.ts"
import type { SessionInvalidateReason } from "./adapters/desktop-session.ts"
import { defaultTimeoutMs } from "./options.ts"
import {
  blocksSave,
  createSetupEditor,
  type SettingKey,
  type SetupEditor,
  type SetupState,
} from "./setup.ts"
import { setupText } from "./setup-copy.ts"
import { contextFileRow } from "./setup-gui-context.ts"
import { createGUISetupAPI } from "./setup-gui-api.ts"
import { cancelModelPreview, modelSections, patternDialog, press, syncModelPreview } from "./setup-gui-models.ts"

export { setupText }

export const setupEntries = [
  { id: "predictions-enabled", title: "Enable Predictions", description: "Turn next-prompt predictions on or off", keywords: "enabled switch" },
  { id: "predictions-automatic", title: "Predict After Replies", description: "Predict automatically after each reply", keywords: "automatic after replies" },
  { id: "predictions-escalation", title: "Escalation Mode", description: "What happens when a model gives no suggestion", keywords: "escalation second opinion" },
  { id: "predictions-models", title: "Models", description: "Ordered groups of prediction models", keywords: "models groups fallback variant reasoning pattern" },
  { id: "predictions-advanced-timeout", title: "Timeout per model", description: "Milliseconds before a model attempt is abandoned", keywords: "timeout milliseconds" },
  { id: "predictions-advanced-context", title: "Recent interactions", description: "How many recent interactions predictions read", keywords: "context turns interactions" },
  { id: "predictions-advanced-github", title: "Include GitHub PR context", description: "Send linked pull request metadata to prediction providers", keywords: "github pull request pr private" },
  { id: "predictions-advanced-debug", title: "Debug notices", description: "Show safe progress and failure notices", keywords: "debug notices" },
]

const escalationOptions = [
  { value: "off", label: "Off" },
  { value: "manual", label: "Manually" },
  { value: "automatic", label: "Automatically once after no suggestion" },
]

const turnOptions = ["1", "2", "3", "4", "5"].map(value => ({ value, label: value }))
const readOnlyRetryMs = 2500
const renderGapReloadMs = 5000
const saveReloadCooldownMs = 2000
const visitDedupeMs = 1000

export type SetupTarget = { server: string; directory: string; local: boolean }

export type SetupPageContext = {
  host: DesktopHost
  editor(): SetupEditor | undefined
  state(): SetupState | undefined
  locked(): boolean
  readOnly(): boolean
  pinned(): SetupTarget | undefined
  refresh(): void
  openPattern(data: Record<string, unknown>): void
}

export type SetupRegister = {
  page(spec: {
    id: string
    title: string
    icon: string
    entries: { id: string; title: string; description?: string; keywords?: string }[]
    render(view: { Memo(key: string, version: string, build: () => unknown): unknown }, props: { target?: string }): unknown
  }): void
  dialog(spec: {
    id: string
    title: string
    render(data: Record<string, unknown>): unknown
  }): void
}

const serverLabel = (value: SetupTarget) => (value.local ? "this computer" : value.server)
const targetKey = (value: SetupTarget) => JSON.stringify([value.server, value.directory])

function saveMessage(value: Readonly<SetupState> | undefined): string | undefined {
  if (!value) return undefined
  if (value.error) return `${value.error} If this persists, update the Predictions plugin on both this client and the server.`
  const result = value.lastSave
  // Say why Save is off, next to Save, whichever section the problem is in.
  if (!result) return value.issues.find(issue => issue.severity === "error")?.message
  if (result.kind === "saved") return "Saved. The new settings are active."
  if (result.kind === "saved_not_active") return "Saved on disk, but activation is not verified. Reopen settings to check the active values."
  if (result.kind === "invalid") return result.issues.find(issue => issue.field === "contextFile")?.message ?? "Fix the highlighted settings before saving."
  return result.message
}

/** Registers the Predictions Settings page and pattern dialog against a host-independent DesktopHost. */
export function registerSetupGUI(
  host: DesktopHost,
  register: SetupRegister,
  target: () => SetupTarget | undefined,
  openStatus: () => void,
  onInvalidate?: (fn: (reason?: SessionInvalidateReason) => void) => Off,
  onVisit?: (fn: () => void) => Off,
): () => void {
  let disposed = false
  let advanced = false
  let lastTargetProp: string | undefined
  let lastTargetSignature = ""
  let syncingTimeout = false
  let lastRenderAt: number | undefined
  let lastLoadAt: number | undefined
  let lastSaveAt: number | undefined
  let gapReloadTimer: ReturnType<typeof setTimeout> | undefined
  let pinned: { key: string; target: SetupTarget; editor: SetupEditor; failedWithoutServer: boolean } | undefined

  const signal = host.signal()
  const timeoutEditor = host.editor(String(defaultTimeoutMs))
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (run: () => void, delay: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!disposed) run()
    }, delay)
    timers.add(timer)
    return timer
  }

  const clearGapReload = () => {
    if (!gapReloadTimer) return
    clearTimeout(gapReloadTimer)
    timers.delete(gapReloadTimer)
    gapReloadTimer = undefined
  }

  const refresh = () => {
    if (!disposed) signal.fire()
  }

  const serverListed = (server: string) => host.servers.list().some(item => item.key === server)

  const setTimeoutField = (next: string) => {
    if (timeoutEditor.text() === next) return
    syncingTimeout = true
    try {
      timeoutEditor.set(next)
    } finally {
      syncingTimeout = false
    }
    refresh()
  }

  const syncTimeoutFromState = () => {
    const value = pinned?.editor.state()
    if (!value) return
    const next = String(value.fields.timeoutMs ?? defaultTimeoutMs)
    setTimeoutField(next)
  }

  const loadEditor = (editor: SetupEditor, initial = false) => {
    if (disposed || pinned?.editor !== editor) return
    clearGapReload()
    lastLoadAt = Date.now()
    const entry = pinned
    entry.failedWithoutServer = !serverListed(entry.target.server)
    void editor.load().then(() => {
      if (disposed || pinned?.editor !== editor) return
      const s = editor.state()
      if (!s.error && s.snapshot) entry.failedWithoutServer = false
      else if (s.error && !serverListed(entry.target.server)) entry.failedWithoutServer = true
      if (!s.dirty) syncTimeoutFromState()
      // The Desktop main bridge can still be starting on first open; one quiet retry avoids a stuck read-only view.
      if (initial && s.snapshot && !s.snapshot.writable) {
        later(() => {
          if (pinned?.editor === editor && !editor.state().dirty) void loadEditor(editor)
        }, readOnlyRetryMs)
      }
    })
  }

  const refreshCleanDraft = () => {
    if (disposed || !pinned) return
    const s = pinned.editor.state()
    if (s.dirty || !s.snapshot || s.loading || s.saving) return
    if (lastSaveAt !== undefined && Date.now() - lastSaveAt < saveReloadCooldownMs) return
    loadEditor(pinned.editor)
  }

  const onEditorChanged = () => {
    if (disposed) return
    const next = target()
    if (next && pinned && pinned.key !== targetKey(next) && !pinned.editor.state().dirty && !pinned.editor.state().saving) {
      pinned.editor.dispose()
      open(next)
      return
    }
    syncModelPreview(pageCtx)
    signal.fire()
  }

  const open = (value: SetupTarget) => {
    if (disposed) return
    const editor = createSetupEditor(createGUISetupAPI(host, { server: value.server, directory: value.directory }), onEditorChanged)
    pinned = { key: targetKey(value), target: value, editor, failedWithoutServer: false }
    lastTargetSignature = `${value.server}\u0000${value.directory}\u0000${value.local}`
    lastSaveAt = undefined
    setTimeoutField(String(defaultTimeoutMs))
    loadEditor(editor, true)
  }

  const syncTarget = (fromServers = false) => {
    if (disposed) return
    const next = target()
    let changed = false
    if (next) {
      if (!pinned) {
        open(next)
        return
      }
      if (pinned.key !== targetKey(next) && !pinned.editor.state().dirty && !pinned.editor.state().saving) {
        pinned.editor.dispose()
        open(next)
        return
      }
      if (pinned.key === targetKey(next) && pinned.target.local !== next.local) {
        pinned.target = next
        changed = true
      }
      const pinnedState = pinned.editor.state()
      if (
        fromServers &&
        pinned.failedWithoutServer &&
        !pinnedState.loading &&
        serverListed(pinned.target.server)
      ) {
        pinned.failedWithoutServer = false
        if (!pinnedState.snapshot && !pinnedState.dirty && !pinnedState.saving) {
          loadEditor(pinned.editor)
          return
        }
      }
      if (fromServers) changed = true
    }
    const nextSignature = next ? `${next.server}\u0000${next.directory}\u0000${next.local}` : ""
    if (nextSignature !== lastTargetSignature) {
      lastTargetSignature = nextSignature
      changed = true
    }
    if (changed) signal.fire()
  }

  const current = () => pinned?.editor
  const state = () => pinned?.editor.state()
  const readOnly = () => {
    const value = state()
    return !value?.snapshot || !value.snapshot.writable
  }
  const locked = () => readOnly() || !!state()?.saving || !!state()?.loading
  const switching = () => {
    const next = target()
    return !!pinned && !!next && pinned.target.server !== next.server ? next : undefined
  }
  const edit = (patch: Partial<Record<SettingKey, unknown>>) => {
    try {
      current()?.change(patch)
    } catch {
      /* invalid values are surfaced by draft validation */
    }
  }

  const pageCtx: SetupPageContext = {
    host,
    editor: current,
    state,
    locked,
    readOnly,
    pinned: () => pinned?.target,
    refresh,
    openPattern: data => host.dialogs.open("predictions-pattern", data),
  }

  const offs: Off[] = [
    timeoutEditor.onChange(value => {
      if (syncingTimeout || disposed) return
      const trimmed = value.trim()
      edit({ timeoutMs: /^[0-9]+$/.test(trimmed) ? Number(trimmed) : null })
    }),
    host.sessions.onRouted(() => syncTarget(false)),
    host.servers.onChanged(() => syncTarget(true)),
    ...(onInvalidate
      ? [
          onInvalidate(reason => {
            const prevPinned = pinned
            syncTarget(false)
            if (pinned === prevPinned && (reason === "config.updated" || reason === "plugin.updated")) {
              refreshCleanDraft()
            }
          }),
        ]
      : []),
    ...(onVisit ? [onVisit(refreshCleanDraft)] : []),
  ]

  syncTarget(false)

  register.dialog({
    id: "predictions-pattern",
    title: "Model pattern",
    render: data => patternDialog(pageCtx, data),
  })

  register.page({
    id: "predictions",
    title: "Predictions",
    icon: "comment",
    entries: [
      { id: "predictions", title: "Predictions Setup", description: "Configure prediction models and behavior", keywords: "predictions setup settings" },
      ...setupEntries,
    ],
    render(view, props) {
      if (props.target !== lastTargetProp) {
        lastTargetProp = props.target
        if (props.target?.startsWith("predictions-advanced")) advanced = true
      }

      const now = Date.now()
      const resumedAfterGap =
        lastRenderAt !== undefined &&
        now - lastRenderAt >= renderGapReloadMs &&
        (lastLoadAt === undefined || now - lastLoadAt >= visitDedupeMs)
      lastRenderAt = now
      if (resumedAfterGap && !gapReloadTimer) {
        gapReloadTimer = later(() => {
          gapReloadTimer = undefined
          refreshCleanDraft()
        }, 0)
      }

      const nextTarget = target()
      const listed = pinned ? serverListed(pinned.target.server) : true
      const memoVersion = `${signal.version()}:${advanced ? 1 : 0}:${pinned?.key ?? ""}:${listed ? 1 : 0}:${nextTarget ? `${nextTarget.server}:${nextTarget.directory}:${nextTarget.local}` : ""}`

      return view.Memo("predictions-settings-page", memoVersion, () => {
        const ui = host.ui
        const currentState = state()
        const fields = currentState?.fields ?? {}
        const flag = (name: "enabled" | "automatic" | "includeGithubPRContext" | "debug", fallback: boolean) =>
          typeof fields[name] === "boolean" ? (fields[name] as boolean) : fallback
        const isReadOnly = readOnly()
        const isLocked = locked()
        const switchTarget = switching()

        const pageDescription = pinned
          ? `User prediction preferences on ${serverLabel(pinned.target)}. ${setupText.scope}`
          : "Connect to an OpenCode server to review prediction settings."

        const children: unknown[] = [
          ui.row({ w: "full", align: "center", justify: "between", gap: 12, wrap: true }, [
            ui.text(pageDescription, { size: 13, color: "text-weak", wrap: true, grow: 1, shrink: true }),
            ui.button({
              text: "Prediction status and preview",
              size: "small",
              variant: "neutral",
              onPress: () => openStatus(),
            }),
          ]),
        ]

        if (switchTarget) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-switch",
                  title: `Switch to ${serverLabel(switchTarget)}`,
                  description: currentState?.dirty
                    ? "This page has unsaved changes for another server. Switching discards them."
                    : "The selected server changed.",
                },
                ui.button({
                  text: "Switch server",
                  size: "small",
                  variant: "neutral",
                  disabled: !!currentState?.saving,
                  onPress: press(pageCtx, async () => {
                    const next = switching()
                    if (!next || !pinned) return
                    const pinnedKey = pinned.key
                    if (state()?.dirty) {
                      const confirmed = await host.dialogs.confirm({
                        title: "Discard unsaved prediction settings?",
                        body: `Your changes apply to ${serverLabel(pinned.target)} and will be discarded.`,
                        confirmLabel: "Discard and switch",
                        destructive: true,
                      })
                      if (!confirmed || disposed) return
                      const latest = switching()
                      if (!latest || pinned?.key !== pinnedKey || targetKey(latest) !== targetKey(next)) return
                    }
                    if (disposed) return
                    pinned?.editor.dispose()
                    open(next)
                  }),
                }),
              ),
            ]),
          )
        }

        const missingServerError =
          !!pinned &&
          !!currentState?.error &&
          (pinned.failedWithoutServer || !serverListed(pinned.target.server))

        if (!pinned || (!currentState?.loading && (missingServerError || (!currentState?.snapshot && !currentState?.error)))) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow({
                id: "predictions-unavailable",
                title: "Settings are not connected",
                description: "Open a project or connect to an OpenCode server to edit prediction settings.",
              }),
            ]),
          )
        }

        if (currentState?.loading) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow({ id: "predictions-loading", title: "Loading settings" }, ui.loader({})),
            ]),
          )
        }

        if (currentState?.error && !missingServerError) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-error",
                  role: "alert",
                  title: "Settings are unavailable",
                  description: saveMessage(currentState),
                },
                ui.button({
                  text: "Try again",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    if (pinned) loadEditor(pinned.editor)
                  },
                }),
              ),
            ]),
          )
        }

        if (currentState?.snapshot && !currentState.snapshot.writable) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-readonly",
                  title: "Read-only",
                  description: `${currentState.snapshot.reason ?? "This configuration cannot be edited here."} Current values are shown; edit the configuration file manually to change them.`,
                },
                ui.button({
                  text: "Check again",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    if (pinned) loadEditor(pinned.editor)
                  },
                }),
              ),
            ]),
          )
        }

        if (currentState?.snapshot) {
          children.push(
            ui.settingsList({ title: "Behavior" }, [
              ui.settingsRow(
                {
                  id: "predictions-enabled",
                  title: "Enable Predictions",
                  description: "Suggest a next prompt after a completed reply.",
                },
                ui.switch({
                  label: "Enable Predictions",
                  checked: flag("enabled", true),
                  disabled: isLocked,
                  onChange: (event: { checked?: boolean }) => edit({ enabled: Boolean(event.checked) }),
                }),
              ),
              ui.settingsRow(
                {
                  id: "predictions-automatic",
                  title: "Predict After Replies",
                  description: "Predict automatically after each reply. When off, request predictions manually.",
                },
                ui.switch({
                  label: "Predict After Replies",
                  checked: flag("automatic", true),
                  disabled: isLocked,
                  onChange: (event: { checked?: boolean }) => edit({ automatic: Boolean(event.checked) }),
                }),
              ),
              ui.settingsRow(
                {
                  id: "predictions-escalation",
                  title: "Escalation Mode",
                  description: setupText.escalation,
                },
                ui.select({
                  label: "Escalation Mode",
                  options: escalationOptions,
                  value: typeof fields.escalation === "string" ? fields.escalation : "manual",
                  disabled: isLocked,
                  onChange: (event: { value?: string }) => {
                    if (typeof event.value === "string") edit({ escalation: event.value })
                  },
                }),
              ),
            ]),
          )

          if (!flag("enabled", true)) {
            children.push(ui.text(setupText.disabled, { size: 12, color: "text-weak", wrap: true }))
          }

          for (const section of modelSections(pageCtx)) {
            if (section) children.push(section)
          }

          const timeoutError = currentState.issues.find(issue => issue.field === "timeoutMs" && issue.severity === "error")?.message

          children.push(
            ui.settingsList({ title: "Advanced" }, [
              ui.settingsRow(
                {
                  id: "predictions-advanced",
                  title: "Advanced settings",
                  description: "Timeout, recent interactions, context sources and debug notices.",
                },
                ui.button({
                  text: advanced ? "Hide advanced settings" : "Show advanced settings",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    advanced = !advanced
                    refresh()
                  },
                }),
              ),
              ...(advanced
                ? [
                    ui.settingsRow(
                      {
                        id: "predictions-advanced-timeout",
                        title: "Timeout per model",
                        description: `Milliseconds, a whole number from 1 to 2147483647. Default ${defaultTimeoutMs}.`,
                      },
                      ui.col({ gap: 4, align: "end" }, [
                        ui.field({
                          editor: timeoutEditor,
                          label: "Timeout per model",
                          size: "small",
                          disabled: isLocked,
                          invalid: !!timeoutError,
                        }),
                        timeoutError ? ui.text(timeoutError, { role: "alert", size: 12, color: "status-danger", wrap: true }) : undefined,
                      ]),
                    ),
                    ui.settingsRow(
                      {
                        id: "predictions-advanced-context",
                        title: "Recent interactions",
                        description: "How many recent interactions predictions read, 1 to 5. Default 3.",
                      },
                      ui.select({
                        label: "Recent interactions",
                        options: turnOptions,
                        value: String(fields.contextTurns ?? 3),
                        disabled: isLocked,
                        onChange: (event: { value?: string }) => {
                          if (typeof event.value === "string") edit({ contextTurns: Number(event.value) })
                        },
                      }),
                    ),
                    contextFileRow(pageCtx),
                    ui.settingsRow(
                      {
                        id: "predictions-advanced-github",
                        title: "Include GitHub PR context",
                        description: setupText.github,
                      },
                      ui.switch({
                        label: "Include GitHub PR context",
                        checked: flag("includeGithubPRContext", false),
                        disabled: isLocked,
                        onChange: (event: { checked?: boolean }) => edit({ includeGithubPRContext: Boolean(event.checked) }),
                      }),
                    ),
                    ui.settingsRow(
                      {
                        id: "predictions-advanced-debug",
                        title: "Debug notices",
                        description: "Show safe progress and failure notices, never raw provider errors.",
                      },
                      ui.switch({
                        label: "Debug notices",
                        checked: flag("debug", false),
                        disabled: isLocked,
                        onChange: (event: { checked?: boolean }) => edit({ debug: Boolean(event.checked) }),
                      }),
                    ),
                  ]
                : []),
            ]),
          )

          const hasSavedOverrides = Object.keys(currentState.snapshot.overrides ?? {}).length > 0
          // Reset edits the draft across every section, so it sits just before the Save row that commits it.
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-reset",
                  title: "Reset to defaults",
                  description: hasSavedOverrides
                    ? "Replace every setting on this page with its default. Nothing changes until you save."
                    : "Every setting already uses its default.",
                },
                ui.button({
                  text: "Reset to defaults",
                  size: "small",
                  variant: "neutral",
                  disabled: isLocked || !hasSavedOverrides,
                  onPress: press(pageCtx, async () => {
                    if (
                      state()?.dirty &&
                      !(await host.dialogs.confirm({
                        title: "Replace unsaved prediction settings?",
                        body: "This replaces your draft with defaults. Save to apply the reset.",
                        confirmLabel: "Reset to defaults",
                      }))
                    ) {
                      return
                    }
                    const ed = current()
                    if (!ed) return
                    ed.resetPreferences()
                    syncTimeoutFromState()
                  }),
                }),
              ),
            ]),
          )

          const statusText = saveMessage(currentState)
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-save",
                  title: "Save changes",
                  description: setupText.warning,
                },
                ui.row({ gap: 8, wrap: true, justify: "end" }, [
                  currentState.blocked
                    ? ui.button({
                        text: "Reload settings",
                        size: "small",
                        variant: "neutral",
                        disabled: !!currentState.saving,
                        onPress: press(pageCtx, async () => {
                          if (
                            state()?.dirty &&
                            !(await host.dialogs.confirm({
                              title: "Discard unsaved prediction settings?",
                              body: "Reloading shows the saved settings and discards your unsaved changes.",
                              confirmLabel: "Reload and discard",
                              destructive: true,
                            }))
                          ) {
                            return
                          }
                          if (pinned) loadEditor(pinned.editor)
                        }),
                      })
                    : undefined,
                  ui.button({
                    text: "Discard changes",
                    size: "small",
                    variant: "neutral",
                    disabled: !currentState.dirty || !!currentState.saving,
                    onPress: () => {
                      current()?.discard()
                      syncTimeoutFromState()
                    },
                  }),
                  ui.button({
                    text: currentState.saving ? "Saving…" : "Save changes",
                    size: "small",
                    variant: "contrast",
                    disabled: isReadOnly || !currentState.dirty || !!currentState.saving || blocksSave(currentState.issues),
                    onPress: press(pageCtx, async () => {
                      const ed = current()
                      if (!ed) return
                      const result = await ed.save()
                      if (pinned?.editor === ed && (result.kind === "saved" || result.kind === "saved_not_active")) {
                        lastSaveAt = Date.now()
                      }
                      if (!disposed && !state()?.dirty) syncTimeoutFromState()
                    }),
                  }),
                ]),
              ),
            ]),
          )

          if (statusText) {
            children.push(ui.text(statusText, { role: "status", size: 12, color: "text-weak", wrap: true }))
          }
        }

        return ui.col({ w: "full", gap: 16 }, children)
      })
    },
  })

  return () => {
    if (disposed) return
    disposed = true
    gapReloadTimer = undefined
    for (const off of offs) off()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    cancelModelPreview(pageCtx)
    pinned?.editor.dispose()
    pinned = undefined
  }
}
