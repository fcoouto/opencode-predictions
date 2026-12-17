import type { SetupPageContext } from "./setup-gui.ts"
import { contextFileIssue, contextFileText, setupText } from "./setup-copy.ts"
import type { ContextFileStatus, SetupEditor } from "./setup.ts"

type ContextView = "checking" | "unsupported" | "unavailable" | "unset" | "set"
type SetContextStatus = Extract<ContextFileStatus, { set: true }>

const rowID = "predictions-advanced-context-file"
const openFailedByEditor = new WeakMap<SetupEditor, boolean>()

function normalizePath(raw: string, windows: boolean): { root: string; path: string } | undefined {
  if (!raw) return undefined
  const drive = /^[A-Za-z]:[\\/]/.test(raw)
  const unc = /^\\\\[^\\]+[\\/][^\\/]+/.test(raw) || (windows && /^\/\/[^/]+\/[^/]+/.test(raw))
  const slash = windows || drive || unc ? raw.replace(/\\/g, "/") : raw

  let root: string
  let rest: string
  if (drive) {
    root = `${slash[0].toLowerCase()}:/`
    rest = slash.slice(3)
  } else if (unc) {
    const match = /^\/\/([^/]+)\/([^/]+)/.exec(slash)
    if (!match) return undefined
    root = `//${match[1].toLowerCase()}/${match[2].toLowerCase()}/`
    rest = slash.slice(match[0].length)
  } else if (slash.startsWith("/")) {
    root = "/"
    rest = slash.slice(1)
  } else {
    return undefined
  }

  const stack: string[] = []
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (stack.length > 0) stack.pop()
      continue
    }
    stack.push(seg)
  }

  const joined = root + stack.join("/")
  return { root, path: windows || drive || unc ? joined.toLowerCase() : joined }
}

function isInsideWorkspace(filePath: string, directory: string | undefined, platform: string): boolean {
  if (!directory) return false
  const windows = platform === "windows"
  const winPath = windows || /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")
  if (filePath.endsWith("/") || (winPath && filePath.endsWith("\\"))) return false
  const dir = normalizePath(directory, windows)
  const file = normalizePath(filePath, windows)
  if (!dir || !file || dir.root !== file.root) return false
  const prefix = dir.path.endsWith("/") ? dir.path : `${dir.path}/`
  return file.path.startsWith(prefix) && file.path.length > prefix.length
}

/** Builds the Advanced -> Context file settings row for the Predictions Settings page. */
export function contextFileRow(ctx: SetupPageContext): unknown {
  const ui = ctx.host.ui
  const value = ctx.state()
  const editor = ctx.editor()

  const view: ContextView =
    !value || value.contextLoading || value.context === undefined
      ? "checking"
      : value.context === "unsupported" || value.context === "unavailable"
        ? value.context
        : value.context.set
          ? "set"
          : "unset"

  const status: SetContextStatus | undefined =
    typeof value?.context === "object" && value.context.set ? value.context : undefined
  const staged = value?.contextChange
  const stagedCopy =
    staged === "managed" ? contextFileText.staged : staged === "none" ? contextFileText.stagedOff : undefined
  const missing = status?.state === "missing"
  const contextLocked = ctx.locked() || !!value?.contextLoading
  const local = !!ctx.pinned()?.local

  const target =
    status && status.state !== "missing" && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(status.absolute)
      ? status
      : undefined
  const revealable = view === "set" && local && !!target
  const openable =
    revealable &&
    !!target &&
    isInsideWorkspace(target.absolute, ctx.pinned()?.directory, ctx.host.system.platform) &&
    (target.managed || /\.(?:md|markdown|txt)$/i.test(target.absolute))

  const pathLine = status
    ? status.state === "ok" && status.bytes !== undefined && !staged
      ? contextFileText.okLine(status.path, status.bytes)
      : status.path
    : undefined
  const issueLine = status && !staged ? contextFileText.issue(status.state, status.bytes) : undefined
  const openFailed = editor ? !!openFailedByEditor.get(editor) : false
  const fieldIssue = contextFileIssue(value)

  const descriptionLines: string[] = []
  if (view === "checking") {
    descriptionLines.push(contextFileText.checking)
  } else if (view === "unsupported") {
    descriptionLines.push(setupText.contextFileManual, contextFileText.unsupported)
  } else if (view === "unavailable") {
    descriptionLines.push(contextFileText.unavailable)
    if (stagedCopy) descriptionLines.push(stagedCopy)
  } else if (view === "unset") {
    descriptionLines.push(stagedCopy ?? setupText.contextFile)
  } else {
    if (pathLine) descriptionLines.push(pathLine)
    if (!staged && status?.state === "empty") descriptionLines.push(contextFileText.empty)
    if (stagedCopy) descriptionLines.push(stagedCopy)
  }

  const stageContext = (change: "managed" | "none" | undefined) => {
    ctx.editor()?.setContextFile(change)
  }

  const openContextFile = (show: boolean) => {
    const activeEditor = ctx.editor()
    if (!target || !activeEditor || !(show ? revealable : openable)) return
    let opened = false
    try {
      opened = Boolean(show ? ctx.host.system.reveal(target.absolute) : ctx.host.system.openPath(target.absolute))
    } catch {
      opened = false
    }
    const nextFailed = !opened
    if (Boolean(openFailedByEditor.get(activeEditor)) !== nextFailed) {
      openFailedByEditor.set(activeEditor, nextFailed)
      ctx.refresh()
    }
  }

  const actionButton = (
    text: string,
    onPress: () => void,
    opts?: { variant?: "contrast" | "neutral"; disabled?: boolean; focusReturn?: string },
  ) =>
    ui.button({
      text,
      size: "small",
      variant: opts?.variant ?? "neutral",
      ...(opts?.disabled !== undefined ? { disabled: opts.disabled } : {}),
      ...(opts?.focusReturn !== undefined ? { focusReturn: opts.focusReturn } : {}),
      onPress,
    })

  const buttons: unknown[] = []
  if (view === "unset" && !staged) {
    buttons.push(actionButton("Use a context file", () => stageContext("managed"), { variant: "contrast", disabled: contextLocked, focusReturn: rowID }))
  }
  if (view === "set" && !staged && missing && status?.managed === true) {
    buttons.push(actionButton("Create it again", () => stageContext("managed"), { disabled: contextLocked, focusReturn: rowID }))
  }
  if (view === "set" && !staged && missing && status?.managed === false) {
    buttons.push(actionButton("Use predictions-context.md instead", () => stageContext("managed"), { disabled: contextLocked, focusReturn: rowID }))
  }
  if (staged) {
    buttons.push(actionButton("Undo", () => stageContext(undefined), { disabled: contextLocked, focusReturn: rowID }))
  }
  if (view === "set" && !staged) {
    buttons.push(actionButton("Stop using", () => stageContext("none"), { disabled: contextLocked, focusReturn: rowID }))
  }
  if (openable) {
    buttons.push(actionButton("Open file", () => openContextFile(false)))
  }
  if (revealable) {
    buttons.push(actionButton(contextFileText.reveal(ctx.host.system.platform), () => openContextFile(true)))
  }
  if (view === "unset" || view === "set" || view === "unavailable") {
    buttons.push(actionButton("Check again", () => { void ctx.editor()?.refreshContext() }, { disabled: !!value?.contextLoading }))
  }

  const extras: unknown[] = []
  if (issueLine) {
    extras.push(
      ui.row({ gap: 6, align: "center" }, [
        ui.icon("outline-hexagonal-warning", { size: 16, tone: "warning" }),
        ui.text(issueLine, { size: 12, color: "status-warning", wrap: true }),
      ]),
    )
  }
  if (openFailed) {
    extras.push(ui.text(contextFileText.openFailed, { role: "alert", size: 12, color: "status-danger", wrap: true }))
  }
  if (fieldIssue) {
    extras.push(ui.text(fieldIssue, { role: "alert", size: 12, color: "status-danger", wrap: true }))
  }

  const actionNode =
    view === "checking"
      ? ui.loader({})
      : buttons.length > 0
        ? ui.row({ gap: 8, wrap: true, justify: "end" }, buttons)
        : undefined

  const control =
    extras.length > 0
      ? ui.col({ gap: 6, align: "end" }, [...(actionNode ? [actionNode] : []), ...extras])
      : actionNode

  return ui.settingsRow(
    {
      key: rowID,
      id: rowID,
      title: "Context file",
      description: descriptionLines.join("\n"),
    },
    control,
  )
}
