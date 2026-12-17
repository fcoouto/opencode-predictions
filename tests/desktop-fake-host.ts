import type { DesktopHost, GhostKind, HostResponse, HostSession, Off, RequestOptions } from "../src/adapters/desktop-host.ts"

export type FakeHost = DesktopHost & {
  calls: {
    rpc: { rpcID: string; method: string; input: unknown; options?: RequestOptions }[]
    request: { method: "GET" | "POST"; path: string; body?: unknown; options?: RequestOptions }[]
    ghost: [string | undefined, GhostKind][]
    inserted: string[]
    toasts: Parameters<DesktopHost["toast"]>[0][]
    announced: string[]
    cancelled: number
  }
  emit: {
    text(t: string): void
    focus(f: boolean): void
    session(s: HostSession): void
    routed(s?: HostSession): void
    servers(list?: { key: string; isLocal: boolean; current: boolean }[]): void
    event(e: { type: string; data?: any; serverId?: string; directory?: string }): void
  }
  respond: {
    rpc(method: string, response: HostResponse | Promise<HostResponse>): void
    request(path: RegExp, response: HostResponse | Promise<HostResponse>): void
  }
  ui: Record<string, (...args: any[]) => { kind: string; props: any; children: any }>
}

export type FakeHostOverrides = {
  [K in keyof DesktopHost]?: DesktopHost[K] extends (...args: any[]) => any
    ? DesktopHost[K]
    : Partial<DesktopHost[K]>
}

export function createFakeHost(overrides: FakeHostOverrides = {}): FakeHost {
  const calls: FakeHost["calls"] = {
    rpc: [],
    request: [],
    ghost: [],
    inserted: [],
    toasts: [],
    announced: [],
    cancelled: 0,
  }

  let composerText = ""
  let composerFocused = true
  let routedSession: HostSession | undefined
  let serversList: { key: string; isLocal: boolean; current: boolean }[] = [
    { key: "local", isLocal: true, current: true },
  ]
  let nextID = 0

  const textListeners = new Set<(text: string) => void>()
  const focusListeners = new Set<(focused: boolean) => void>()
  const sessionListeners = new Set<(session: HostSession) => void>()
  const routedListeners = new Set<() => void>()
  const serverListeners = new Set<() => void>()
  const eventListeners = new Set<{
    prefix: string
    server: string
    fn: (event: { type: string; data: any; serverId: string; directory?: string }) => void
  }>()

  const rpcResponders = new Map<string, HostResponse | Promise<HostResponse>>()
  const requestResponders: { pattern: RegExp; response: HostResponse | Promise<HostResponse> }[] = []
  const memories = new Map<string, unknown>()

  const listen = <T extends (...args: any[]) => void>(set: Set<T>, fn: T): Off => {
    set.add(fn)
    return () => set.delete(fn)
  }

  const ui = new Proxy({} as FakeHost["ui"], {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined
      return (...args: any[]) => ({
        kind: prop,
        props: args[0],
        children: args.length > 1 ? (args.length === 2 && Array.isArray(args[1]) ? args[1] : args.slice(1)) : [],
      })
    },
  })

  const base: DesktopHost = {
    composer: {
      active: () => true,
      focused: () => composerFocused,
      composing: () => false,
      pickerOpen: () => false,
      quotable: () => true,
      directory: () => "/w",
      text: () => composerText,
      insertText(text) {
        composerText += text
        calls.inserted.push(text)
      },
      focus() {
        composerFocused = true
      },
      ghost(text, kind) {
        calls.ghost.push([text, kind])
      },
      onText: fn => listen(textListeners, fn),
      onFocus: fn => listen(focusListeners, fn),
    },
    sessions: {
      routed: () => routedSession,
      onChanged: fn => listen(sessionListeners, fn),
      onRouted: fn => listen(routedListeners, fn),
    },
    servers: {
      list: () => serversList,
      onChanged: fn => listen(serverListeners, fn),
    },
    server: {
      async request(method, path, body, options) {
        calls.request.push({ method, path, ...(body !== undefined ? { body } : {}), ...(options !== undefined ? { options } : {}) })
        for (let i = requestResponders.length - 1; i >= 0; i--) {
          if (requestResponders[i].pattern.test(path)) return await requestResponders[i].response
        }
        return { ok: false, status: 0, text: "", error: `Unmocked request: ${method} ${path}` }
      },
      async rpc(rpcID, method, input, options) {
        calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
        if (rpcResponders.has(method)) return await rpcResponders.get(method)!
        return { ok: false, status: 0, text: "", error: `Unmocked RPC method: ${method}` }
      },
      onEvent(prefix, server, fn) {
        const entry = { prefix, server, fn }
        eventListeners.add(entry)
        return () => eventListeners.delete(entry)
      },
    },
    run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
      if (signal.aborted) {
        calls.cancelled += 1
        return Promise.reject(signal.reason)
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          calls.cancelled += 1
          signal.removeEventListener("abort", onAbort)
          reject(signal.reason)
        }
        signal.addEventListener("abort", onAbort, { once: true })
        Promise.resolve().then(work).then(
          value => {
            if (settled) return
            settled = true
            signal.removeEventListener("abort", onAbort)
            resolve(value)
          },
          error => {
            if (settled) return
            settled = true
            signal.removeEventListener("abort", onAbort)
            reject(error)
          },
        )
      })
    },
    dialogs: {
      anyOpen: () => false,
      confirm: async () => false,
      alert: async () => {},
      select: async () => undefined,
      open: () => {},
      close: () => {},
    },
    menu: async () => undefined,
    toast(spec) {
      calls.toasts.push(spec)
      return { dismiss: () => {} }
    },
    layout: { openSettings: () => {}, focus: () => {} },
    keybind: () => undefined,
    system: {
      randomID: () => `fake-id-${++nextID}`,
      reveal: () => true,
      openPath: () => true,
      reducedMotion: () => false,
      platform: "macos",
    },
    app: {
      version: "2.6.0",
      announce(message) {
        calls.announced.push(message)
      },
    },
    memory<T>(name: string, initial: T) {
      if (!memories.has(name)) memories.set(name, initial)
      return {
        get: () => memories.get(name) as T,
        set(value: T) {
          memories.set(name, value)
        },
      }
    },
    signal() {
      let count = 0
      return {
        fire() {
          count += 1
        },
        version: () => count,
      }
    },
    editor(initial) {
      let value = initial
      const listeners = new Set<(text: string) => void>()
      return {
        text: () => value,
        set(next) {
          value = next
          for (const fn of listeners) fn(next)
        },
        onChange: fn => listen(listeners, fn),
      }
    },
    ui,
  }

  const host: FakeHost = {
    ...base,
    ...overrides,
    composer: { ...base.composer, ...overrides.composer },
    sessions: { ...base.sessions, ...overrides.sessions },
    servers: { ...base.servers, ...overrides.servers },
    server: { ...base.server, ...overrides.server },
    dialogs: { ...base.dialogs, ...overrides.dialogs },
    layout: { ...base.layout, ...overrides.layout },
    system: { ...base.system, ...overrides.system },
    app: { ...base.app, ...overrides.app },
    ui: (overrides.ui ?? ui) as FakeHost["ui"],
    calls,
    emit: {
      text(t) {
        composerText = t
        for (const fn of textListeners) fn(t)
      },
      focus(f) {
        composerFocused = f
        for (const fn of focusListeners) fn(f)
      },
      session(s) {
        if (routedSession?.id === s.id) routedSession = s
        for (const fn of sessionListeners) fn(s)
      },
      routed(s) {
        routedSession = s
        for (const fn of routedListeners) fn()
      },
      servers(list) {
        if (list !== undefined) serversList = list
        for (const fn of [...serverListeners]) fn()
      },
      event(e) {
        const normalized = {
          type: e.type,
          data: e.data,
          serverId: e.serverId ?? "local",
          ...(e.directory !== undefined ? { directory: e.directory } : {}),
        }
        for (const entry of [...eventListeners]) {
          if (!normalized.type.startsWith(entry.prefix)) continue
          if (entry.server !== "*" && entry.server !== normalized.serverId) continue
          entry.fn(normalized)
        }
      },
    },
    respond: {
      rpc(method, response) {
        rpcResponders.set(method, response)
      },
      request(path, response) {
        requestResponders.push({ pattern: path, response })
      },
    },
  }

  return host
}
