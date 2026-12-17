import type { SetupPageContext } from "./setup-gui.ts"
import { contextFileIssue, contextFileText, setupText } from "./setup-copy.ts"
import type { ContextFileStatus, SetupEditor } from "./setup.ts"

type ContextView = "checking" | "unsupported" | "unavailable" | "unset" | "set"
type SetContextStatus = Extract<ContextFileStatus, { set: true }>

const rowID = "predictions-advanced-context-file"
const openFailedByEditor = new WeakMap<SetupEditor, boolean>()

// Lowercases A-Z only. toLowerCase() also folds other letters: U+212A KELVIN SIGN becomes "k".
const asciiLower = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase())

// True when a path has a ".." segment under either separator. Such a path is never treated as inside: a symlinked
// directory before the ".." would make the OS resolve it somewhere else, and lexical resolution cannot see that.
const hasParentSegment = (path: string) => path.split(/[\\/]/).includes("..")

// Returns the root and the joined path, with "." dropped. A POSIX path starts with "/". On Windows only a drive root
// (C:/) or a UNC root (//server/share/) is accepted; a bare "/" or "\" root returns undefined. A ".." returns undefined.
function normalizePath(raw: string, windows: boolean): { root: string; path: string } | undefined {
  if (!raw) return undefined
  let root: string
  let rest: string
  if (windows) {
    const slash = raw.replace(/\\/g, "/")
    const drive = /^([A-Za-z]):\/(.*)$/.exec(slash)
    const unc = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(slash)
    if (drive) {
      root = `${asciiLower(drive[1])}:/`
      rest = drive[2]
    } else if (unc && ![unc[1], unc[2]].some(part => part === "." || part === "..")) {
      root = asciiLower(`//${unc[1]}/${unc[2]}/`)
      rest = unc[3] ?? ""
    } else {
      return undefined
    }
  } else {
    if (!raw.startsWith("/")) return undefined
    root = "/"
    rest = raw.slice(1)
  }

  const stack: string[] = []
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") return undefined
    stack.push(seg)
  }

  const joined = root + stack.join("/")
  return { root, path: windows ? asciiLower(joined) : joined }
}

// True only when filePath is a file strictly inside directory. Both must be absolute on this platform.
function isInsideWorkspace(filePath: string, directory: string | undefined, platform: string): boolean {
  if (!directory || /[\\/]$/.test(filePath) || hasParentSegment(filePath) || hasParentSegment(directory)) return false
  const windows = platform === "windows"
  const dir = normalizePath(directory, windows)
  const file = normalizePath(filePath, windows)
  if (!dir || !file || dir.root !== file.root) return false
  const prefix = dir.path.endsWith("/") ? dir.path : `${dir.path}/`
  return file.path.startsWith(prefix) && file.path.length > prefix.length
}

type ContextAccess = {
  view: ContextView
  status: SetContextStatus | undefined
  target: SetContextStatus | undefined
  revealable: boolean
  openable: boolean
}

// What the row may do right now. Render reads it for the buttons; each press reads it again before it acts.
function contextAccess(ctx: SetupPageContext): ContextAccess {
  const value = ctx.state()
  const view: ContextView =
    !value || value.contextLoading || value.context === undefined
      ? "checking"
      : value.context === "unsupported" || value.context === "unavailable"
        ? value.context
        : value.context.set
          ? "set"
          : "unset"
  const status = typeof value?.context === "object" && value.context.set ? value.context : undefined
  // Show and Open need a real absolute path on this computer.
  const target =
    status && status.state !== "missing" && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(status.absolute) ? status : undefined
  const revealable = view === "set" && !!ctx.pinned()?.local && !!target
  // Open hands the file to the system's default handler, which can run a program. It is offered only for the
  // server's own file or a text file inside the active workspace.
  // "unreadable" means the server found something that is not a regular file, symlinks included. Opening it would let
  // the OS follow the link past the workspace and text-extension rules, so it gets Show only.
  const openable =
    revealable &&
    target !== undefined &&
    target.state !== "unreadable" &&
    isInsideWorkspace(target.absolute, ctx.pinned()?.directory, ctx.host.system.platform) &&
    (target.managed || /\.(?:md|markdown|txt)$/i.test(target.absolute))
  return { view, status, target, revealable, openable }
}

/** Builds the Advanced -> Context file settings row for the Predictions Settings page. */
export function contextFileRow(ctx: SetupPageContext): unknown {
  const ui = ctx.host.ui
  const value = ctx.state()
  const editor = ctx.editor()
  const { view, status, revealable, openable } = contextAccess(ctx)

  const staged = value?.contextChange
  const stagedCopy =
    staged === "managed" ? contextFileText.staged : staged === "none" ? contextFileText.stagedOff : undefined
  const missing = status?.state === "missing"
  const contextLocked = ctx.locked() || !!value?.contextLoading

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
    // Checked again at press time: the status may have changed since this row rendered.
    const now = contextAccess(ctx)
    const activeEditor = ctx.editor()
    const target = now.target
    if (!target || !activeEditor || !(show ? now.revealable : now.openable)) return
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
