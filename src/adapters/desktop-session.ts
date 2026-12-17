import type { ClientState } from "../client.ts"
import type { DesktopHost, HostResponse, HostSession, Off } from "./desktop-host.ts"

// OpenCode v2.6.1 REST endpoints (packages/protocol/src/groups/*.ts)
// Default server location: packages/protocol/src/groups/location.ts (location.get)
const defaultLocationPath = "/api/location"
// Session info (time.idle, time.updated, time.busy, outcome, parentID): packages/protocol/src/groups/session.ts (session.get)
const sessionPath = (id: string) => `/api/session/${encodeURIComponent(id)}`
// Pending prompt queue (inbox): packages/protocol/src/groups/session.ts (session.inbox.list)
const sessionInboxPath = (id: string) => `/api/session/${encodeURIComponent(id)}/inbox`
// Pending forms (also backs QuestionTool prompts in packages/core/src/tool/plugin/question.ts): packages/protocol/src/groups/session.ts (session.form.list)
const sessionFormPath = (id: string) => `/api/session/${encodeURIComponent(id)}/form`
// Pending permission requests: packages/protocol/src/groups/permission.ts (session.permission.list)
const sessionPermissionPath = (id: string) => `/api/session/${encodeURIComponent(id)}/permission`
// Newest session messages (newest-first page): packages/protocol/src/groups/message.ts (session.messages)
const messagesPageLimit = 20
const sessionMessagesPath = (id: string) => `/api/session/${encodeURIComponent(id)}/message?limit=${messagesPageLimit}&order=desc`

// OpenCode v2.6.1 server events (packages/schema/src/*.ts)
// Config and plugin updates: packages/schema/src/config.ts, packages/schema/src/plugin.ts
const configUpdatedEvent = "config.updated"
const pluginUpdatedEvent = "plugin.updated"
// Queue (inbox) updates: packages/schema/src/session-event.ts
const queueEventPrefix = "session.inbox."
const queueEvents = new Set([
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed",
])
// Permission updates: packages/schema/src/permission.ts
const permissionEventPrefix = "permission."
const permissionEvents = new Set([
  "permission.asked",
  "permission.replied",
])
// Form updates (no separate question.* event exists in v2.6.1 packages/schema/src/event-manifest.ts): packages/schema/src/form.ts
const formEventPrefix = "form."
const formEvents = new Set([
  "form.created",
  "form.replied",
  "form.cancelled",
])

const maxCacheEntries = 32

type SessionCacheEntry = {
  status: "loading" | "ready" | "ineligible" | "error"
  generation: number
  completion?: number
  automaticEligible?: boolean
}

type MessageCacheEntry = {
  status: "loading" | "ready" | "error"
  completed: boolean
  generation: number
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > maxCacheEntries) map.delete(map.keys().next().value!)
}

function unwrapData(res: HostResponse): unknown {
  if (!res.ok || res.json === undefined || res.json === null) return undefined
  if (typeof res.json === "object" && "data" in res.json && res.json.data !== undefined) return res.json.data
  return res.json
}

function unwrapList(res: HostResponse): unknown[] | undefined {
  const data = unwrapData(res)
  return Array.isArray(data) ? data : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function isCompletedAssistantReply(messages: unknown[]): boolean {
  const newest = messages.find(item => {
    if (!item || typeof item !== "object") return false
    const msg = item as { type?: unknown; status?: unknown }
    return msg.type === "user" || msg.type === "assistant" || (msg.type === "compaction" && msg.status !== "failed")
  }) as {
    type?: unknown
    finish?: unknown
    time?: { completed?: unknown }
    content?: unknown
  } | undefined

  if (!newest || newest.type !== "assistant") return false
  if (newest.time?.completed === undefined || newest.time.completed === null) return false
  if (newest.finish === "tool-calls") return false
  if (!Array.isArray(newest.content)) return false
  return newest.content.some(part => {
    if (!part || typeof part !== "object") return false
    const record = part as { type?: unknown; text?: unknown }
    return record.type === "text" && typeof record.text === "string" && record.text.trim().length > 0
  })
}

function sessionCacheKey(session: HostSession): string {
  return JSON.stringify([session.serverId, session.directory, session.id, session.version, session.messagesVersion])
}

function isBaseEligible(session: HostSession | undefined): session is HostSession {
  return !!session && !session.parentId && session.status === "idle" && !!session.id && !!session.serverId && !!session.directory
}

function eventSessionId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined
  const record = data as { sessionID?: unknown; form?: { sessionID?: unknown } }
  if (typeof record.sessionID === "string") return record.sessionID
  if (record.form && typeof record.form === "object" && typeof record.form.sessionID === "string") return record.form.sessionID
  return undefined
}

export type SessionInvalidateReason =
  | typeof configUpdatedEvent
  | typeof pluginUpdatedEvent
  | "routed"
  | "servers"
  | "location"

export function createSessionState(host: DesktopHost): {
  state(draft: string, eligible: boolean): ClientState | undefined
  scope(): string | undefined
  target(): { server: string; directory: string; local: boolean } | undefined
  replyCompleted(): boolean
  onInvalidate(fn: (reason?: SessionInvalidateReason) => void): Off
  dispose(): void
} {
  let disposed = false
  let sessionGeneration = 0
  let messageGeneration = 0
  let locationGeneration = 0
  let subscribedServer: string | undefined
  let eventOffs: Off[] = []

  let defaultLocationServer: string | undefined
  let defaultLocation: string | undefined
  let defaultLocationLoading = false

  const sessionCache = new Map<string, SessionCacheEntry>()
  const messageCache = new Map<string, MessageCacheEntry>()
  const invalidateListeners = new Set<(reason?: SessionInvalidateReason) => void>()

  const localServer = () => host.servers.list().find(server => server.isLocal)
  const isLocalServer = (serverId: string) => host.servers.list().some(server => server.key === serverId && server.isLocal)
  const targetServerKey = () => host.sessions.routed()?.serverId ?? localServer()?.key

  const fireInvalidate = (reason: SessionInvalidateReason) => {
    if (disposed) return
    for (const fn of [...invalidateListeners]) fn(reason)
  }

  const clearEventSubscriptions = () => {
    for (const off of eventOffs) off()
    eventOffs = []
    subscribedServer = undefined
  }

  const syncDefaultLocation = () => {
    if (disposed) return
    const local = localServer()
    if (!local) {
      defaultLocationServer = undefined
      defaultLocation = undefined
      defaultLocationLoading = false
      locationGeneration += 1
      return
    }
    if (local.key !== defaultLocationServer) {
      defaultLocationServer = local.key
      defaultLocation = undefined
      defaultLocationLoading = false
      locationGeneration += 1
    }
    if (host.sessions.routed() || defaultLocation !== undefined || defaultLocationLoading) return

    const serverKey = local.key
    const generation = ++locationGeneration
    defaultLocationLoading = true
    void (async () => {
      let directory: string | undefined
      try {
        const res = await host.server.request("GET", defaultLocationPath, undefined, { server: serverKey })
        const data = unwrapData(res)
        if (data && typeof data === "object" && typeof (data as { directory?: unknown }).directory === "string") {
          const candidate = (data as { directory: string }).directory
          if (candidate.length > 0) directory = candidate
        }
      } catch {
        directory = undefined
      }
      if (disposed || generation !== locationGeneration || defaultLocationServer !== serverKey) return
      defaultLocationLoading = false
      if (!directory || directory === defaultLocation) return
      defaultLocation = directory
      if (!host.sessions.routed()) fireInvalidate("location")
    })()
  }

  const ensureSessionState = (session: HostSession, forceRefresh = false): SessionCacheEntry | undefined => {
    if (disposed || !isBaseEligible(session)) return undefined
    const key = sessionCacheKey(session)
    if (forceRefresh) sessionCache.delete(key)
    const existing = sessionCache.get(key)
    if (existing) return existing

    const generation = ++sessionGeneration
    const entry: SessionCacheEntry = { status: "loading", generation }
    setBounded(sessionCache, key, entry)

    const options = { server: session.serverId, directory: session.directory }
    void (async () => {
      try {
        const [infoRes, inboxRes, formRes, permRes] = await Promise.all([
          host.server.request("GET", sessionPath(session.id), undefined, options),
          host.server.request("GET", sessionInboxPath(session.id), undefined, options),
          host.server.request("GET", sessionFormPath(session.id), undefined, options),
          host.server.request("GET", sessionPermissionPath(session.id), undefined, options),
        ])
        if (disposed || sessionCache.get(key) !== entry || entry.generation !== generation) return

        const info = unwrapData(infoRes)
        const inbox = unwrapList(inboxRes)
        const forms = unwrapList(formRes)
        const permissions = unwrapList(permRes)

        if (!info || typeof info !== "object" || !inbox || !forms || !permissions) {
          entry.status = "error"
          return
        }

        const record = info as {
          id?: unknown
          parentID?: unknown
          outcome?: unknown
          location?: { directory?: unknown }
          time?: { idle?: unknown; updated?: unknown; busy?: unknown }
        }

        if (record.id !== undefined && record.id !== session.id) {
          entry.status = "error"
          return
        }
        if (record.location && typeof record.location === "object" && typeof record.location.directory === "string" && record.location.directory !== session.directory) {
          entry.status = "ineligible"
          return
        }
        if (record.parentID || record.outcome === "interrupted") {
          entry.status = "ineligible"
          return
        }

        const idle = asPositiveNumber(record.time?.idle)
        const updated = asPositiveNumber(record.time?.updated)
        const busy = asPositiveNumber(record.time?.busy)
        const completion = idle ?? updated
        if (!completion || (busy !== undefined && (busy > completion || !idle))) {
          entry.status = "ineligible"
          return
        }

        if (inbox.length > 0 || forms.length > 0 || permissions.length > 0) {
          entry.status = "ineligible"
          return
        }

        entry.status = "ready"
        entry.completion = completion
        entry.automaticEligible = !!idle
      } catch {
        if (disposed || sessionCache.get(key) !== entry || entry.generation !== generation) return
        entry.status = "error"
      }
    })()

    return entry
  }

  const refreshForEvent = (event: { type: string; data: any; serverId: string }) => {
    if (disposed || event.serverId !== targetServerKey()) return
    const routed = host.sessions.routed()
    if (!routed) return
    const targetSessionId = eventSessionId(event.data)
    if (targetSessionId !== undefined && targetSessionId !== routed.id) return
    sessionCache.delete(sessionCacheKey(routed))
    ensureSessionState(routed, true)
  }

  const syncEventSubscriptions = () => {
    if (disposed) return
    const server = targetServerKey()
    if (server === subscribedServer) return
    clearEventSubscriptions()
    subscribedServer = server
    if (!server) return

    const onInvalidateEvent = (expectedType: typeof configUpdatedEvent | typeof pluginUpdatedEvent) => (event: { type: string; serverId: string }) => {
      if (disposed || event.type !== expectedType || event.serverId !== targetServerKey()) return
      fireInvalidate(expectedType)
    }

    eventOffs = [
      host.server.onEvent(configUpdatedEvent, server, onInvalidateEvent(configUpdatedEvent)),
      host.server.onEvent(pluginUpdatedEvent, server, onInvalidateEvent(pluginUpdatedEvent)),
      host.server.onEvent(queueEventPrefix, server, event => {
        if (queueEvents.has(event.type)) refreshForEvent(event)
      }),
      host.server.onEvent(permissionEventPrefix, server, event => {
        if (permissionEvents.has(event.type)) refreshForEvent(event)
      }),
      host.server.onEvent(formEventPrefix, server, event => {
        if (formEvents.has(event.type)) refreshForEvent(event)
      }),
    ]
  }

  const target = (): { server: string; directory: string; local: boolean } | undefined => {
    if (disposed) return undefined
    const routed = host.sessions.routed()
    if (routed) {
      if (!routed.serverId || !routed.directory) return undefined
      return { server: routed.serverId, directory: routed.directory, local: isLocalServer(routed.serverId) }
    }
    const local = localServer()
    if (!local || local.key !== defaultLocationServer || !defaultLocation) return undefined
    return { server: local.key, directory: defaultLocation, local: true }
  }

  const hostOffs: Off[] = [
    host.sessions.onChanged(session => {
      if (disposed) return
      const routed = host.sessions.routed()
      if (routed && routed.id === session.id) ensureSessionState(routed)
    }),
    host.sessions.onRouted(() => {
      if (disposed) return
      syncEventSubscriptions()
      const routed = host.sessions.routed()
      if (routed) ensureSessionState(routed)
      else syncDefaultLocation()
      fireInvalidate("routed")
    }),
    host.servers.onChanged(() => {
      if (disposed) return
      syncEventSubscriptions()
      syncDefaultLocation()
      fireInvalidate("servers")
    }),
  ]

  syncEventSubscriptions()
  const initialSession = host.sessions.routed()
  if (initialSession) ensureSessionState(initialSession)
  else syncDefaultLocation()

  return {
    state(draft: string, eligible: boolean): ClientState | undefined {
      if (disposed) return undefined
      const routed = host.sessions.routed()
      if (!isBaseEligible(routed)) return undefined
      const entry = ensureSessionState(routed)
      if (!entry || entry.status !== "ready" || entry.completion === undefined) return undefined
      return {
        key: `${routed.serverId}/${routed.directory}/${entry.completion}`,
        sessionID: routed.id,
        completion: entry.completion,
        eligible,
        draft,
        automaticEligible: entry.automaticEligible,
      }
    },
    scope(): string | undefined {
      const current = target()
      return current ? JSON.stringify([current.server, current.directory]) : undefined
    },
    target,
    replyCompleted(): boolean {
      if (disposed) return false
      const routed = host.sessions.routed()
      if (!isBaseEligible(routed)) return false
      const key = sessionCacheKey(routed)
      const existing = messageCache.get(key)
      if (existing) return existing.status === "ready" ? existing.completed : false

      const generation = ++messageGeneration
      const entry: MessageCacheEntry = { status: "loading", completed: false, generation }
      setBounded(messageCache, key, entry)

      void (async () => {
        try {
          const res = await host.server.request("GET", sessionMessagesPath(routed.id), undefined, {
            server: routed.serverId,
            directory: routed.directory,
          })
          if (disposed || messageCache.get(key) !== entry || entry.generation !== generation) return
          const messages = unwrapList(res)
          if (!messages) {
            entry.status = "error"
            entry.completed = false
            return
          }
          entry.status = "ready"
          entry.completed = isCompletedAssistantReply(messages)
        } catch {
          if (disposed || messageCache.get(key) !== entry || entry.generation !== generation) return
          entry.status = "error"
          entry.completed = false
        }
      })()

      return false
    },
    onInvalidate(fn: (reason?: SessionInvalidateReason) => void): Off {
      if (disposed) return () => {}
      invalidateListeners.add(fn)
      return () => {
        invalidateListeners.delete(fn)
      }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      clearEventSubscriptions()
      for (const off of hostOffs) off()
      sessionCache.clear()
      messageCache.clear()
      invalidateListeners.clear()
    },
  }
}
