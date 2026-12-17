import type { DesktopHost } from "./adapters/desktop-host.ts"
import type { CatalogModel } from "./models.ts"
import { parseSelector, readGroups, validateSettings, type SettingsInput, type SetupEditor, type SetupState } from "./setup.ts"
import { setupText } from "./setup-copy.ts"
import type { SetupPageContext } from "./setup-gui.ts"

const DEFAULT_VARIANT = "#default"
const previewDelayMs = 300

type PatternSession = {
  id: number
  onDone: (selector: string) => void
}

type PatternState = {
  editor: ReturnType<DesktopHost["editor"]>
  signal: ReturnType<DesktopHost["signal"]>
  session?: PatternSession
}

const previewTimers = new WeakMap<SetupPageContext, ReturnType<typeof setTimeout>>()
const patternStates = new WeakMap<DesktopHost, PatternState>()
let nextPatternSessionId = 0

function readDraftGroups(fields: SettingsInput | undefined): string[][] {
  if (!fields) return []
  try {
    return readGroups(fields) ?? []
  } catch {
    return []
  }
}

function clearPreviewTimer(ctx: SetupPageContext) {
  const timer = previewTimers.get(ctx)
  if (timer === undefined) return
  clearTimeout(timer)
  previewTimers.delete(ctx)
}

/** Cancels this page's pending match preview so none runs after the page is disposed. */
export function cancelModelPreview(ctx: SetupPageContext): void {
  clearPreviewTimer(ctx)
}

/** Schedules or cancels the debounced metadata-only match preview outside render. */
export function syncModelPreview(ctx: SetupPageContext): void {
  const ed = ctx.editor()
  const value = ctx.state()
  const groups = readDraftGroups(value?.fields)
  if (!ed || !value?.snapshot || !groups.length || value.preview || value.previewing || value.previewError || value.loading || value.saving) {
    clearPreviewTimer(ctx)
    return
  }
  clearPreviewTimer(ctx)
  previewTimers.set(
    ctx,
    setTimeout(() => {
      previewTimers.delete(ctx)
      if (ctx.editor() !== ed) return
      const latest = ctx.state()
      if (
        !latest?.snapshot ||
        !readDraftGroups(latest.fields).length ||
        latest.preview ||
        latest.previewing ||
        latest.previewError ||
        latest.loading ||
        latest.saving
      ) {
        return
      }
      void ed.preview()
    }, previewDelayMs),
  )
}

function getPatternState(host: DesktopHost): PatternState {
  let entry = patternStates.get(host)
  if (!entry) {
    const editor = host.editor("")
    const signal = host.signal()
    editor.onChange(() => signal.fire())
    entry = { editor, signal }
    patternStates.set(host, entry)
  }
  return entry
}

function modelName(selector: string, catalog: readonly CatalogModel[]): string | undefined {
  const hash = selector.indexOf("#")
  const base = hash < 0 ? selector : selector.slice(0, hash)
  const model = catalog.find(item => item.providerID + "/" + item.id === base)
  return model ? (model.name ?? model.id) : undefined
}

function display(selector: string, catalog: readonly CatalogModel[]): string {
  return modelName(selector, catalog) ?? selector
}

function selectorFor(model: CatalogModel, variant: string | undefined): string {
  return model.providerID + "/" + model.id + (variant ? "#" + variant : "")
}

function entryDetail(selector: string, catalog: readonly CatalogModel[]): string | undefined {
  const parsed = parseSelector(selector, catalog)
  if (parsed.kind === "model") {
    return parsed.model.providerID + "/" + parsed.model.id + (parsed.variant ? ` · Reasoning: ${parsed.variant}` : "")
  }
  return selector.includes("*") ? "Pattern" : undefined
}

/**
 * Starts an action from a press. Psychoscript does not await press handlers, so the handler returns nothing
 * and a failed action is reported here instead of becoming an unhandled rejection.
 */
export function press(ctx: SetupPageContext, action: () => unknown): () => void {
  return () => {
    void (async () => {
      await action()
    })().catch(() => {
      // duration is in seconds, as desktop-plugin.ts's toastDurationSeconds.
      ctx.host.toast({ title: setupText.actionFailed, variant: "error", persistent: false, duration: 8 })
    })
  }
}

function swap<T>(items: readonly T[], from: number, to: number): T[] {
  const copy = [...items]
  ;[copy[from], copy[to]] = [copy[to], copy[from]]
  return copy
}

function issuesFor(state: Readonly<SetupState> | undefined, group: number, entry?: number) {
  return (state?.issues ?? []).filter(
    issue => issue.field === "models" && issue.group === group && (entry === undefined ? issue.entry === undefined : issue.entry === entry),
  )
}

function editName(selector: string, group: number, entry: number, catalog: readonly CatalogModel[]): string {
  return `Edit ${display(selector, catalog)}, group ${group + 1}, entry ${entry + 1}`
}

function actionMenuName(selector: string, group: number, entry: number, catalog: readonly CatalogModel[]): string {
  return `Actions for ${display(selector, catalog)}, group ${group + 1}, entry ${entry + 1}`
}

function setGroups(ctx: SetupPageContext, value: string[][]): void {
  ctx.editor()?.setGroups(value.filter(group => group.length))
}

function afterRemoval(ctx: SetupPageContext, index: number, remaining: string[][]): void {
  if (remaining.length === 0) {
    ctx.host.layout.focus("predictions-models-add-model")
    return
  }
  const target = remaining[index] ? index : Math.max(0, index - 1)
  ctx.host.layout.focus(`predictions-group-${target}-actions`)
}

function addTo(ctx: SetupPageContext, targetEditor: SetupEditor | undefined, destination: number | "new", selector: string): void {
  if (!targetEditor || ctx.editor() !== targetEditor || ctx.locked()) return
  const next = readDraftGroups(ctx.state()?.fields).map(group => [...group])
  if (destination === "new" || !next[destination]) next.push([selector])
  else next[destination].push(selector)
  setGroups(ctx, next)
}

function replaceAt(
  ctx: SetupPageContext,
  targetEditor: SetupEditor | undefined,
  group: number,
  entry: number,
  was: string,
  selector: string,
): void {
  const currentGroups = readDraftGroups(ctx.state()?.fields)
  if (!targetEditor || ctx.editor() !== targetEditor || ctx.locked() || currentGroups[group]?.[entry] !== was) return
  const next = currentGroups.map(items => [...items])
  next[group][entry] = selector
  setGroups(ctx, next)
  ctx.host.layout.focus(`predictions-entry-${group}-${entry}-edit`)
}

async function pickModel(ctx: SetupPageContext, current?: string): Promise<string | undefined> {
  const ed = ctx.editor()
  const catalog = ctx.state()?.snapshot?.catalog ?? []
  if (!catalog.length) {
    await ctx.host.dialogs.alert({
      title: "No models available",
      body: "This server lists no models. Add a model pattern instead, or connect a provider in OpenCode.",
    })
    return undefined
  }
  const parsed = current === undefined ? undefined : parseSelector(current, catalog)
  const was = parsed?.kind === "model" ? parsed : undefined
  const wasBase = was ? was.model.providerID + "/" + was.model.id : undefined

  const pickedBase = await ctx.host.dialogs.select({
    title: current === undefined ? "Add a model" : "Change model",
    placeholder: "Search by provider or model name",
    ...(wasBase !== undefined ? { value: wasBase } : {}),
    options: catalog.map(item => ({
      value: item.providerID + "/" + item.id,
      label: item.name ?? item.id,
      description: item.providerID + "/" + item.id + (item.enabled ? "" : " — disabled"),
      group: item.providerID,
    })),
  })
  if (pickedBase === undefined || ctx.editor() !== ed) return undefined

  const model = catalog.find(item => item.providerID + "/" + item.id === pickedBase)
  if (!model) return undefined
  if (!model.variants.length) return selectorFor(model, undefined)

  // A level the model no longer offers falls back to highlighting the default.
  const kept =
    model === was?.model && was.variant !== undefined && model.variants.some(item => item.id === was.variant)
      ? was.variant
      : DEFAULT_VARIANT

  const pickedVariant = await ctx.host.dialogs.select({
    title: `Reasoning for ${model.name ?? model.id}`,
    value: kept,
    options: [{ value: DEFAULT_VARIANT, label: "Default reasoning" }, ...model.variants.map(item => ({ value: item.id, label: item.id }))],
  })
  if (pickedVariant === undefined || ctx.editor() !== ed) return undefined
  return selectorFor(model, pickedVariant === DEFAULT_VARIANT ? undefined : pickedVariant)
}

async function addModel(ctx: SetupPageContext, destination: number | "new", expectedEditor?: SetupEditor): Promise<void> {
  const ed = expectedEditor ?? ctx.editor()
  if (!ed || ctx.editor() !== ed || ctx.locked()) return
  const selector = await pickModel(ctx)
  if (selector) addTo(ctx, ed, destination, selector)
}

function openPatternDialog(ctx: SetupPageContext, options: { initial?: string; onDone: (selector: string) => void }): void {
  const state = getPatternState(ctx.host)
  const sessionId = ++nextPatternSessionId
  state.session = { id: sessionId, onDone: options.onDone }
  state.editor.set(options.initial ?? "")
  ctx.openPattern({
    sessionId,
    ...(options.initial !== undefined ? { initial: options.initial } : {}),
  })
}

async function editEntry(ctx: SetupPageContext, group: number, entry: number): Promise<void> {
  const ed = ctx.editor()
  const was = readDraftGroups(ctx.state()?.fields)[group]?.[entry]
  if (!ed || was === undefined || ctx.locked()) return
  const catalog = ctx.state()?.snapshot?.catalog ?? []
  if (parseSelector(was, catalog).kind === "pattern") {
    openPatternDialog(ctx, {
      initial: was,
      onDone: selector => replaceAt(ctx, ed, group, entry, was, selector),
    })
    return
  }
  const selector = await pickModel(ctx, was)
  if (selector) replaceAt(ctx, ed, group, entry, was, selector)
}

async function openAddMenu(ctx: SetupPageContext, anchorKey: string, label: string, destination: number | "new"): Promise<void> {
  const ed = ctx.editor()
  if (!ed || ctx.locked()) return
  const picked = await ctx.host.menu({
    anchorKey,
    label,
    items: [
      { id: "model", label: "Model…", icon: "models" },
      { id: "pattern", label: "Pattern… (for example provider/family-*)", icon: "code" },
    ],
  })
  if (!picked || ctx.editor() !== ed || ctx.locked()) return
  if (picked === "model") {
    await addModel(ctx, destination, ed)
  } else if (picked === "pattern") {
    openPatternDialog(ctx, { onDone: selector => addTo(ctx, ed, destination, selector) })
  }
}

async function openGroupActionsMenu(ctx: SetupPageContext, index: number): Promise<void> {
  const ed = ctx.editor()
  const currentGroups = readDraftGroups(ctx.state()?.fields)
  const group = currentGroups[index]
  if (!ed || !group || ctx.locked()) return

  const picked = await ctx.host.menu({
    anchorKey: `predictions-group-${index}-actions`,
    label: `Group ${index + 1} actions`,
    items: [
      { id: "up", label: "Move group up", disabled: index === 0 },
      { id: "down", label: "Move group down", disabled: index === currentGroups.length - 1 },
      { separator: true },
      { id: "remove", label: "Remove group", icon: "outline-trash" },
    ],
  })
  if (!picked || ctx.editor() !== ed || ctx.locked()) return

  const latestGroups = readDraftGroups(ctx.state()?.fields)
  if (picked === "up" || picked === "down") {
    const to = picked === "up" ? index - 1 : index + 1
    if (to < 0 || to >= latestGroups.length || !latestGroups[index]) return
    setGroups(ctx, swap(latestGroups, index, to))
    ctx.host.layout.focus(`predictions-group-${to}-actions`)
    return
  }

  if (picked === "remove") {
    const latestGroup = latestGroups[index]
    if (!latestGroup) return
    const signature = latestGroup.join("\u0000")
    if (latestGroup.length > 1) {
      const confirmed = await ctx.host.dialogs.confirm({
        title: `Remove Group ${index + 1}?`,
        body: `This removes ${latestGroup.length} models from the draft. Nothing changes until you save.`,
        confirmLabel: "Remove group",
        destructive: true,
      })
      if (!confirmed || ctx.editor() !== ed || ctx.locked()) return
    }
    const afterConfirmGroups = readDraftGroups(ctx.state()?.fields)
    if (afterConfirmGroups[index]?.join("\u0000") !== signature) return
    const next = afterConfirmGroups.filter((_, position) => position !== index)
    setGroups(ctx, next)
    afterRemoval(ctx, index, next)
  }
}

async function openEntryActionsMenu(
  ctx: SetupPageContext,
  index: number,
  entry: number,
  selector: string,
  catalog: readonly CatalogModel[],
): Promise<void> {
  const ed = ctx.editor()
  const currentGroups = readDraftGroups(ctx.state()?.fields)
  const group = currentGroups[index]
  if (!ed || !group || group[entry] !== selector || ctx.locked()) return

  const picked = await ctx.host.menu({
    anchorKey: `predictions-entry-${index}-${entry}-actions`,
    label: actionMenuName(selector, index, entry, catalog),
    items: [
      { id: "up", label: "Move up", disabled: entry === 0 },
      { id: "down", label: "Move down", disabled: entry === group.length - 1 },
      { separator: true },
      { id: "remove", label: "Remove", icon: "outline-trash" },
    ],
  })
  if (!picked || ctx.editor() !== ed || ctx.locked()) return

  const latestGroups = readDraftGroups(ctx.state()?.fields)
  const latestGroup = latestGroups[index]
  if (!latestGroup || latestGroup[entry] !== selector) return

  if (picked === "up" || picked === "down") {
    const to = picked === "up" ? entry - 1 : entry + 1
    if (to < 0 || to >= latestGroup.length) return
    const next = latestGroups.map(items => [...items])
    next[index] = swap(next[index], entry, to)
    setGroups(ctx, next)
    ctx.host.layout.focus(`predictions-entry-${index}-${to}-actions`)
    return
  }

  if (picked === "remove") {
    const next = latestGroups.map(items => [...items])
    next[index].splice(entry, 1)
    const kept = next.filter(items => items.length)
    setGroups(ctx, kept)
    if (next[index].length) {
      const target = Math.min(entry, next[index].length - 1)
      ctx.host.layout.focus(`predictions-entry-${index}-${target}-actions`)
    } else {
      afterRemoval(ctx, index, kept)
    }
  }
}

function warningRow(ui: DesktopHost["ui"], message: string) {
  return ui.row({ gap: 6, align: "start" }, [
    ui.icon("outline-hexagonal-warning", { size: 14, tone: "warning" }),
    ui.text(message, { size: 12, color: "status-warning", wrap: true, shrink: true }),
  ])
}

/** Builds the Models settings section and one section per configured fallback group. */
export function modelSections(ctx: SetupPageContext): unknown[] {
  const currentState = ctx.state()
  if (!currentState?.snapshot) return []

  const ui = ctx.host.ui
  const isLocked = ctx.locked()
  const groups = readDraftGroups(currentState.fields)
  const catalog = currentState.snapshot.catalog

  const modelsControls =
    groups.length === 0
      ? ui.row({ gap: 8, wrap: true, justify: "end" }, [
          ui.button({
            key: "predictions-models-add-model",
            text: "Add a model",
            size: "small",
            variant: "contrast",
            disabled: isLocked,
            onPress: press(ctx, () => addModel(ctx, "new")),
          }),
          ui.button({
            key: "predictions-models-add-pattern",
            text: "Add model pattern",
            size: "small",
            variant: "neutral",
            disabled: isLocked,
            onPress: () => {
              const ed = ctx.editor()
              openPatternDialog(ctx, { onDone: selector => addTo(ctx, ed, "new", selector) })
            },
          }),
        ])
      : ui.row({ gap: 8, wrap: true, justify: "end" }, [
          ui.button({
            key: "predictions-models-add-group",
            text: "Add group",
            icon: "plus",
            size: "small",
            variant: "neutral",
            menuTrigger: true,
            disabled: isLocked,
            onPress: press(ctx, () => openAddMenu(ctx, "predictions-models-add-group", "Add group", "new")),
          }),
          ui.iconButton({
            key: "predictions-models-refresh",
            icon: "refresh",
            label: "Refresh matches",
            help: "Refresh matches",
            size: "small",
            variant: "ghost-muted",
            disabled: isLocked || Boolean(currentState.previewing),
            onPress: press(ctx, () => ctx.editor()?.preview()),
          }),
        ])

  const modelsRowControl = currentState.previewError
    ? ui.col({ gap: 4, align: "end" }, [
        modelsControls,
        ui.text(currentState.previewError, { role: "status", size: 12, color: "text-weak", wrap: true }),
      ])
    : modelsControls

  const modelsDescription =
    groups.length === 0
      ? `Add a model or a model pattern to start predicting.\n${setupText.order}\n${setupText.cost}`
      : `${setupText.order}\n${setupText.cost}`

  const sections: unknown[] = [
    ui.settingsList({ title: "Models" }, [
      ui.settingsRow(
        {
          id: "predictions-models",
          title: groups.length === 0 ? "No models configured" : "Fallback order",
          description: modelsDescription,
        },
        modelsRowControl,
      ),
    ]),
  ]

  for (let index = 0; index < groups.length; index++) {
    const group = groups[index]
    const count = currentState.preview?.groups[index]?.candidates.length
    const summaryTitle =
      count === undefined
        ? currentState.previewError
          ? "Match count unavailable"
          : "Counting matches…"
        : `${count} ${count === 1 ? "model matches" : "models match"} now`

    const groupIssues = issuesFor(currentState, index)
    const groupControls = ui.row({ gap: 8, wrap: true, justify: "end" }, [
      ui.button({
        key: `predictions-group-${index}-add`,
        text: `Add to Group ${index + 1}`,
        icon: "plus",
        size: "small",
        variant: "neutral",
        menuTrigger: true,
        disabled: isLocked,
        onPress: press(ctx, () => openAddMenu(ctx, `predictions-group-${index}-add`, `Add to Group ${index + 1}`, index)),
      }),
      ui.iconButton({
        key: `predictions-group-${index}-actions`,
        icon: "outline-dots",
        label: `Group ${index + 1} actions`,
        size: "small",
        variant: "ghost",
        menuTrigger: true,
        disabled: isLocked,
        onPress: press(ctx, () => openGroupActionsMenu(ctx, index)),
      }),
    ])

    const rows: unknown[] = [
      ui.settingsRow(
        {
          id: `predictions-group-${index}`,
          title: summaryTitle,
        },
        groupIssues.length
          ? ui.col({ gap: 4, align: "end" }, [groupControls, ...groupIssues.map(issue => warningRow(ui, issue.message))])
          : groupControls,
      ),
    ]

    for (let entry = 0; entry < group.length; entry++) {
      const selector = group[entry]
      const entryIssues = issuesFor(currentState, index, entry)
      const entryControls = ui.row({ gap: 8, wrap: true, justify: "end" }, [
        ui.button({
          key: `predictions-entry-${index}-${entry}-edit`,
          text: "Edit",
          label: editName(selector, index, entry, catalog),
          size: "small",
          variant: "neutral",
          disabled: isLocked,
          onPress: press(ctx, () => editEntry(ctx, index, entry)),
        }),
        ui.iconButton({
          key: `predictions-entry-${index}-${entry}-actions`,
          icon: "outline-dots",
          label: actionMenuName(selector, index, entry, catalog),
          size: "small",
          variant: "ghost",
          menuTrigger: true,
          disabled: isLocked,
          onPress: press(ctx, () => openEntryActionsMenu(ctx, index, entry, selector, catalog)),
        }),
      ])

      rows.push(
        ui.settingsRow(
          {
            id: `predictions-entry-${index}-${entry}`,
            title: `${entry + 1}. ${display(selector, catalog)}`,
            ...(entryDetail(selector, catalog) !== undefined ? { description: entryDetail(selector, catalog) } : {}),
          },
          entryIssues.length
            ? ui.col({ gap: 4, align: "end" }, [entryControls, ...entryIssues.map(issue => warningRow(ui, issue.message))])
            : entryControls,
        ),
      )
    }

    sections.push(
      ui.settingsList(
        { title: `Group ${index + 1} — ${index === 0 ? "Tried first" : `If Group ${index} fails`}` },
        rows,
      ),
    )
  }

  return sections
}

/** Renders the modal dialog for adding or editing a model pattern selector with live validation. */
export function patternDialog(ctx: SetupPageContext, data: Record<string, unknown>): unknown {
  const state = getPatternState(ctx.host)
  state.signal.version()

  // Render only reads. openPatternDialog seeds the editor before the dialog opens.
  const editing = typeof data.initial === "string"
  const trimmed = state.editor.text().trim()
  const problem = trimmed ? validateSettings({ models: [[trimmed]] })[0]?.message : undefined

  // Close first, then apply, so the draft re-renders with no modal open. A dialog whose session is no longer live changes nothing.
  const submit = () => {
    const text = state.editor.text().trim()
    if (!text) return
    if (validateSettings({ models: [[text]] })[0]?.message) return
    const liveSession = state.session && state.session.id === data.sessionId ? state.session : undefined
    ctx.host.dialogs.close()
    liveSession?.onDone(text)
  }

  const ui = ctx.host.ui
  return ui.col({ w: "full", pad: 16, gap: 12 }, [
    ui.dialogHeader({
      title: editing ? "Edit model pattern" : "Add a model pattern",
      description:
        "Use provider/model-pattern, such as provider/family-*, with an optional #variant. Patterns stay patterns and are matched against current models.",
    }),
    ui.col({ gap: 8 }, [
      ui.field({
        editor: state.editor,
        label: "Model pattern",
        placeholder: "provider/model-*",
        invalid: Boolean(problem),
        onSubmit: submit,
      }),
      problem ? ui.text(problem, { role: "alert", size: 12, color: "status-danger", wrap: true }) : undefined,
    ]),
    ui.row({ justify: "end", gap: 8 }, [
      ui.button({
        text: "Cancel",
        size: "small",
        variant: "neutral",
        onPress: () => ctx.host.dialogs.close(),
      }),
      ui.button({
        text: editing ? "Save pattern" : "Add pattern",
        size: "small",
        variant: "contrast",
        disabled: !trimmed || Boolean(problem),
        onPress: submit,
      }),
    ]),
  ])
}
