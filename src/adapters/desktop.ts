import { communicationText, desktopMeter, type Communication } from "../controller.ts"
import type { DesktopHost, GhostKind, Off } from "./desktop-host.ts"

type Shown =
  | { kind: "suggestion"; text: string; draft: string }
  | { kind: "hint"; text: string }
  | { kind: "status"; text: string; label: string }

const keyGlyphNames: Record<string, string> = {
  "⌥": "Option",
  "⇧": "Shift",
  "⌃": "Control",
  "⌘": "Command",
}

function formatKeybind(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const parts = trimmed
    .split(/\s*\+\s*(?=.)|\s+/)
    .flatMap(chunk => chunk.split(/([⌥⇧⌃⌘])/))
    .filter(Boolean)
    .map(token => keyGlyphNames[token] ?? (/^\p{Ll}$/u.test(token) ? token.toUpperCase() : token))
  return parts.length > 0 ? parts.join(" + ") : undefined
}

export function createDesktopAdapter(host: DesktopHost): {
  eligible(): boolean
  read(): string
  paint(text: string | undefined): boolean
  hint(keys: string | undefined): void
  communicate(value: Communication | undefined): void
  canAccept(): boolean
  insert(text: string): boolean
  dispose(): void
} {
  const shortcut = host.system.platform === "macos" || host.system.platform === "darwin" ? "Option+Shift+P" : "Alt+Shift+P"
  let shown: Shown | undefined
  let lastAnnounced: string | undefined
  let disposed = false

  const announce = (message: string) => {
    if (disposed || lastAnnounced === message) return
    lastAnnounced = message
    host.app.announce(message)
  }

  const clear = () => {
    if (shown) {
      const kind: GhostKind = shown.kind === "status" ? "hint" : shown.kind
      shown = undefined
      host.composer.ghost(undefined, kind)
    }
    lastAnnounced = undefined
  }

  const eligible = (): boolean =>
    !disposed &&
    host.composer.active() &&
    host.composer.focused() &&
    !host.composer.composing() &&
    !host.composer.pickerOpen() &&
    !host.dialogs.anyOpen() &&
    host.composer.quotable() &&
    host.composer.text() === ""

  const offs: Off[] = [
    host.composer.onText(() => {
      if (disposed) return
      const prev = shown
      clear()
      if (prev && prev.kind !== "hint") announce("Prediction dismissed.")
    }),
    host.composer.onFocus(focused => {
      if (disposed) return
      if (!focused) clear()
    }),
    host.sessions.onRouted(() => {
      if (disposed) return
      clear()
    }),
  ]

  return {
    eligible,
    read: () => host.composer.text(),
    paint(text: string | undefined): boolean {
      if (disposed) return false
      if (!text) {
        if (shown?.kind === "suggestion") clear()
        return false
      }
      if (!eligible()) {
        clear()
        return false
      }
      const draft = host.composer.text()
      if (shown?.kind === "suggestion" && shown.text === text && shown.draft === draft) return true
      shown = { kind: "suggestion", text, draft }
      host.composer.ghost(text, "suggestion")
      announce("Prediction ready.")
      return true
    },
    hint(keys: string | undefined): void {
      if (disposed) return
      const formatted = formatKeybind(keys)
      const text = formatted ? `${formatted} for a Prediction.` : undefined
      if (!text) {
        if (shown?.kind === "hint") clear()
        return
      }
      if (!eligible()) {
        clear()
        return
      }
      if (shown && shown.kind !== "hint") return
      if (shown?.kind === "hint" && shown.text === text) return
      shown = { kind: "hint", text }
      host.composer.ghost(text, "hint")
      announce(text)
    },
    communicate(value: Communication | undefined): void {
      if (disposed) return
      const text = value && communicationText(value, host.system.reducedMotion(), shortcut, desktopMeter)
      if (!text) {
        if (shown?.kind === "status") {
          clear()
          announce("Prediction finished.")
        }
        return
      }
      if (!eligible()) {
        clear()
        return
      }
      const label = value.activity
        ? value.activity.kind === "alternative"
          ? `Requesting prediction from ${value.activity.name}.`
          : "Requesting prediction."
        : text
      if (shown?.kind === "status" && shown.text === text && shown.label === label) return
      shown = { kind: "status", text, label }
      // Desktop draws "status" ghosts brighter than the placeholder; "hint" matches it.
      host.composer.ghost(text, "hint")
      announce(label)
    },
    canAccept(): boolean {
      return (
        !disposed &&
        shown?.kind === "suggestion" &&
        shown.draft === host.composer.text() &&
        eligible()
      )
    },
    insert(text: string): boolean {
      if (!eligible()) return false
      clear()
      host.composer.insertText(text)
      host.composer.focus()
      return true
    },
    dispose(): void {
      if (disposed) return
      clear()
      disposed = true
      for (const off of offs) off()
    },
  }
}
