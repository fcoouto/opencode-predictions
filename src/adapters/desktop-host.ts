export type GhostKind = "suggestion" | "hint" | "status"
export type HostSession = {
  id: string
  serverId: string
  directory: string
  parentId?: string
  status?: "idle" | "busy" | "waiting-permission" | "waiting-question" | "error"
  version: number
  messagesVersion: number
}
export type HostResponse = { ok: boolean; status: number; json?: any; text: string; error?: string }
export type RequestOptions = { server?: string; directory?: string; timeout?: number }
export type Off = () => void
export type DesktopHost = {
  composer: {
    active(): boolean
    focused(): boolean
    composing(): boolean
    pickerOpen(): boolean
    quotable(): boolean
    directory(): string
    text(): string
    insertText(text: string): void
    focus(): void
    ghost(text: string | undefined, kind: GhostKind): void
    onText(fn: (text: string) => void): Off
    onFocus(fn: (focused: boolean) => void): Off
  }
  sessions: {
    routed(): HostSession | undefined
    onChanged(fn: (session: HostSession) => void): Off
    onRouted(fn: () => void): Off
  }
  servers: {
    list(): { key: string; isLocal: boolean; current: boolean }[]
    onChanged(fn: () => void): Off
  }
  server: {
    request(method: "GET" | "POST", path: string, body?: unknown, options?: RequestOptions): Promise<HostResponse>
    rpc(rpcID: string, method: string, input: unknown, options?: RequestOptions): Promise<HostResponse>
    onEvent(prefix: string, server: string, fn: (event: { type: string; data: any; serverId: string; directory?: string }) => void): Off
  }
  run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T>
  dialogs: {
    anyOpen(): boolean
    confirm(spec: { title: string; body?: string; confirmLabel?: string; destructive?: boolean }): Promise<boolean>
    alert(spec: { title: string; body?: string }): Promise<void>
    select(spec: {
      title: string
      body?: string
      placeholder?: string
      value?: string
      options: { value: string; label: string; description?: string; group?: string }[]
    }): Promise<string | undefined>
    open(id: string, data?: Record<string, unknown>): void
    close(): void
  }
  menu(spec: {
    anchorKey: string
    label: string
    items: ({ id: string; label: string; icon?: string; disabled?: boolean } | { separator: true })[]
  }): Promise<string | undefined>
  toast(spec: {
    title: string
    description?: string
    variant: "default" | "error"
    persistent: boolean
    duration: number
    actions?: { label: string; run(): void }[]
  }): { dismiss(): void }
  layout: { openSettings(page: string): void; focus(key: string): void }
  keybind(commandID: string): string | undefined
  system: {
    randomID(): string
    reveal(path: string): boolean
    openPath(path: string): boolean
    reducedMotion(): boolean
    platform: "macos" | "windows" | "linux" | string
  }
  app: { version: string; announce(message: string): void }
  memory<T>(name: string, initial: T): { get(): T; set(value: T): void }
  signal(): { fire(): void; version(): number }
  editor(initial: string): { text(): string; set(text: string): void; onChange(fn: (text: string) => void): Off }
  ui: Record<string, (...args: any[]) => unknown>
}
