import { test } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../src/adapters/desktop-session.ts"
import type { HostResponse, HostSession } from "../src/adapters/desktop-host.ts"
import { createFakeHost } from "./desktop-fake-host.ts"

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function okJson(json: unknown): HostResponse {
  return { ok: true, status: 200, json, text: JSON.stringify(json) }
}

function httpError(status = 500, error = "Internal Server Error"): HostResponse {
  return { ok: false, status, text: error, error }
}

function makeSession(overrides: Partial<HostSession> = {}): HostSession {
  return {
    id: "sess-1",
    serverId: "local",
    directory: "/w",
    status: "idle",
    version: 1,
    messagesVersion: 1,
    ...overrides,
  }
}

function setupHealthySession(host: ReturnType<typeof createFakeHost>, options: {
  session?: HostSession
  info?: Record<string, unknown>
  inbox?: unknown[]
  forms?: unknown[]
  permissions?: unknown[]
  messages?: unknown[]
  defaultLocation?: string
} = {}) {
  const session = options.session ?? makeSession()
  host.respond.request(/^\/api\/location$/, okJson({
    directory: options.defaultLocation ?? "/default",
    project: { id: "proj-1", directory: options.defaultLocation ?? "/default", canonical: options.defaultLocation ?? "/default" },
  }))
  host.respond.request(new RegExp(`^/api/session/${session.id}$`), okJson({
    data: {
      id: session.id,
      location: { directory: session.directory },
      outcome: "succeeded",
      time: { created: 10, updated: 200, idle: 200 },
      ...options.info,
    },
  }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/inbox$`), okJson({ data: options.inbox ?? [] }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/form$`), okJson({ data: options.forms ?? [] }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/permission$`), okJson({ data: options.permissions ?? [] }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/message(\\?|$)`), okJson({
    data: options.messages ?? [
      { id: "msg-2", type: "idle", outcome: "succeeded", time: { created: 200 } },
      { id: "msg-1", type: "assistant", content: [{ type: "text", text: "Done." }], time: { created: 100, completed: 199 } },
    ],
    cursor: {},
  }))
  return session
}

test("idle root session with a finished reply yields a state", async () => {
  const host = createFakeHost()
  const session = setupHealthySession(host)
  const sessionState = createSessionState(host)
  host.emit.routed(session)

  await flush()

  assert.deepEqual(sessionState.state("hello", true), {
    key: "local//w/200",
    sessionID: "sess-1",
    completion: 200,
    eligible: true,
    draft: "hello",
    automaticEligible: true,
  })
  assert.deepEqual(sessionState.target(), { server: "local", directory: "/w", local: true })
  assert.equal(sessionState.scope(), JSON.stringify(["local", "/w"]))

  const manualOnlySession = makeSession({ id: "sess-2", version: 2 })
  setupHealthySession(host, {
    session: manualOnlySession,
    info: { time: { created: 10, updated: 350 } },
  })
  host.emit.routed(manualOnlySession)
  await flush()

  assert.deepEqual(sessionState.state("", false), {
    key: "local//w/350",
    sessionID: "sess-2",
    completion: 350,
    eligible: false,
    draft: "",
    automaticEligible: false,
  })

  sessionState.dispose()
})

test("subagent, busy, waiting-permission, waiting-question, error and interrupted sessions yield no state", async () => {
  const host = createFakeHost()
  const sessionState = createSessionState(host)

  const cases: { name: string; session: HostSession; info?: Record<string, unknown> }[] = [
    { name: "subagent host", session: makeSession({ id: "s-sub", parentId: "root-1" }) },
    { name: "subagent info", session: makeSession({ id: "s-sub-info" }), info: { parentID: "root-1" } },
    { name: "busy", session: makeSession({ id: "s-busy", status: "busy" }) },
    { name: "waiting-permission", session: makeSession({ id: "s-perm", status: "waiting-permission" }) },
    { name: "waiting-question", session: makeSession({ id: "s-quest", status: "waiting-question" }) },
    { name: "error", session: makeSession({ id: "s-err", status: "error" }) },
    { name: "interrupted", session: makeSession({ id: "s-int" }), info: { outcome: "interrupted" } },
  ]

  for (const item of cases) {
    setupHealthySession(host, { session: item.session, info: item.info })
    host.emit.routed(item.session)
    await flush()
    assert.equal(sessionState.state("", true), undefined, `${item.name} should yield no state`)
  }

  sessionState.dispose()
})

test("queued prompts or open forms yield no state", async () => {
  const host = createFakeHost()
  const sessionState = createSessionState(host)

  const queued = setupHealthySession(host, {
    session: makeSession({ id: "s-queued" }),
    inbox: [{ id: "msg-q", type: "user", delivery: "queue" }],
  })
  host.emit.routed(queued)
  await flush()
  assert.equal(sessionState.state("", true), undefined)

  const withForm = setupHealthySession(host, {
    session: makeSession({ id: "s-form" }),
    forms: [{ id: "frm_1", sessionID: "s-form", title: "Pick", fields: [{ key: "k", type: "string" }] }],
  })
  host.emit.routed(withForm)
  await flush()
  assert.equal(sessionState.state("", true), undefined)

  const withPerm = setupHealthySession(host, {
    session: makeSession({ id: "s-perm" }),
    permissions: [{ id: "per_1", sessionID: "s-perm", action: "bash", resources: ["*"] }],
  })
  host.emit.routed(withPerm)
  await flush()
  assert.equal(sessionState.state("", true), undefined)

  sessionState.dispose()
})

test("fails closed while loading or after an endpoint error", async () => {
  const host = createFakeHost()
  const pendingInfo = deferred<HostResponse>()
  const session = setupHealthySession(host)
  host.respond.request(/^\/api\/session\/sess-1$/, pendingInfo.promise)

  const sessionState = createSessionState(host)
  host.emit.routed(session)

  assert.equal(sessionState.state("", true), undefined)
  pendingInfo.resolve(okJson({
    data: { id: "sess-1", location: { directory: "/w" }, outcome: "succeeded", time: { created: 10, updated: 200, idle: 200 } },
  }))
  await flush()
  assert.ok(sessionState.state("", true))

  const errored = makeSession({ id: "sess-err", version: 1 })
  setupHealthySession(host, { session: errored })
  host.respond.request(/^\/api\/session\/sess-err\/inbox$/, httpError(500))
  host.emit.routed(errored)
  await flush()

  assert.equal(sessionState.state("", true), undefined)
  const callsAfterFailure = host.calls.request.length
  assert.equal(sessionState.state("", true), undefined)
  assert.equal(host.calls.request.length, callsAfterFailure)

  // Stays undefined until the session version changes.
  host.respond.request(/^\/api\/session\/sess-err\/inbox$/, okJson({ data: [] }))
  assert.equal(sessionState.state("", true), undefined)
  assert.equal(host.calls.request.length, callsAfterFailure)

  host.emit.session(makeSession({ id: "sess-err", version: 2 }))
  await flush()
  assert.ok(sessionState.state("", true))

  sessionState.dispose()
})

test("reads each session version at most once", async () => {
  const host = createFakeHost()
  const session = setupHealthySession(host)
  const sessionState = createSessionState(host)
  host.emit.routed(session)
  await flush()

  const before = host.calls.request.length
  for (let i = 0; i < 100; i++) {
    assert.ok(sessionState.state("", true))
  }
  assert.equal(host.calls.request.length, before)

  const sessionCalls = host.calls.request.filter(call => call.path.startsWith("/api/session/sess-1"))
  assert.deepEqual(
    sessionCalls.map(call => call.path).sort(),
    [
      "/api/session/sess-1",
      "/api/session/sess-1/form",
      "/api/session/sess-1/inbox",
      "/api/session/sess-1/permission",
    ],
  )

  sessionState.dispose()
})

test("no routed session targets the local server and its default location", async () => {
  const host = createFakeHost({
    servers: {
      list: () => [
        { key: "remote-1", isLocal: false, current: true },
        { key: "local", isLocal: true, current: false },
      ],
    },
  })
  host.respond.request(/^\/api\/location$/, okJson({
    directory: "/home-default",
    project: { id: "proj-default", directory: "/home-default", canonical: "/home-default" },
  }))

  const sessionState = createSessionState(host)
  await flush()

  assert.deepEqual(sessionState.target(), { server: "local", directory: "/home-default", local: true })
  assert.equal(sessionState.scope(), JSON.stringify(["local", "/home-default"]))
  assert.equal(sessionState.state("", true), undefined)
  assert.equal(host.calls.request[0]?.options?.server, "local")

  const remoteSession = setupHealthySession(host, {
    session: makeSession({ id: "s-rem", serverId: "remote-1", directory: "/rem-dir" }),
  })
  host.emit.routed(remoteSession)
  await flush()
  assert.deepEqual(sessionState.target(), { server: "remote-1", directory: "/rem-dir", local: false })
  assert.equal(sessionState.scope(), JSON.stringify(["remote-1", "/rem-dir"]))

  sessionState.dispose()
})

test("config and plugin events from the target server invalidate; other servers' events do not", async () => {
  const host = createFakeHost({
    servers: {
      list: () => [
        { key: "local", isLocal: true, current: true },
        { key: "remote-1", isLocal: false, current: false },
      ],
    },
  })
  const session = setupHealthySession(host, {
    session: makeSession({ id: "s-1", serverId: "remote-1", directory: "/rem" }),
  })
  const sessionState = createSessionState(host)
  await flush()

  let invalidations = 0
  const off = sessionState.onInvalidate(() => {
    invalidations += 1
  })

  host.emit.routed(session)
  await flush()
  assert.equal(invalidations, 1)

  host.emit.event({ type: "config.updated", serverId: "local" })
  host.emit.event({ type: "plugin.updated", serverId: "local" })
  assert.equal(invalidations, 1)

  host.emit.event({ type: "config.updated", serverId: "remote-1" })
  host.emit.event({ type: "plugin.updated", serverId: "remote-1" })
  assert.equal(invalidations, 3)

  off()
  host.emit.event({ type: "config.updated", serverId: "remote-1" })
  assert.equal(invalidations, 3)

  sessionState.dispose()
})

test("replyCompleted is true only for a finished assistant reply with text", async () => {
  const host = createFakeHost()
  const sessionState = createSessionState(host)

  const checkMessages = async (id: string, messages: unknown[], expected: boolean) => {
    const s = setupHealthySession(host, { session: makeSession({ id }), messages })
    host.emit.routed(s)
    await flush()
    assert.equal(sessionState.replyCompleted(), false)
    await flush()
    assert.equal(sessionState.replyCompleted(), expected, `failed for ${id}`)
  }

  await checkMessages("s-ok", [
    { id: "m3", type: "idle", outcome: "succeeded", time: { created: 30 } },
    { id: "m2", type: "assistant", content: [{ type: "text", text: "Answer" }], time: { created: 20, completed: 29 } },
    { id: "m1", type: "user", text: "Hi", time: { created: 10 } },
  ], true)

  await checkMessages("s-user-last", [
    { id: "m2", type: "user", text: "Hi", time: { created: 20 } },
    { id: "m1", type: "assistant", content: [{ type: "text", text: "Prev" }], time: { created: 10, completed: 15 } },
  ], false)

  await checkMessages("s-incomplete", [
    { id: "m1", type: "assistant", content: [{ type: "text", text: "Partial" }], time: { created: 10 } },
  ], false)

  await checkMessages("s-tool-calls", [
    { id: "m1", type: "assistant", finish: "tool-calls", content: [{ type: "text", text: "Running" }], time: { created: 10, completed: 15 } },
  ], false)

  await checkMessages("s-whitespace", [
    { id: "m1", type: "assistant", content: [{ type: "text", text: "   \n " }], time: { created: 10, completed: 15 } },
  ], false)

  sessionState.dispose()
})

test("replyCompleted reads messages at most once per session version, also after a failure", async () => {
  const host = createFakeHost()
  const session = setupHealthySession(host)
  const sessionState = createSessionState(host)
  host.emit.routed(session)
  await flush()

  // state() does not request messages on its own.
  assert.equal(host.calls.request.filter(call => call.path.includes("/message")).length, 0)

  const pendingMessages = deferred<HostResponse>()
  host.respond.request(/^\/api\/session\/sess-1\/message(\?|$)/, pendingMessages.promise)

  assert.equal(sessionState.replyCompleted(), false)
  assert.equal(sessionState.replyCompleted(), false)
  assert.equal(host.calls.request.filter(call => call.path.includes("/message")).length, 1)

  pendingMessages.resolve(httpError(500))
  await flush()
  assert.equal(sessionState.replyCompleted(), false)
  assert.equal(sessionState.replyCompleted(), false)
  assert.equal(host.calls.request.filter(call => call.path.includes("/message")).length, 1)

  host.respond.request(/^\/api\/session\/sess-1\/message(\?|$)/, okJson({
    data: [{ id: "m1", type: "assistant", content: [{ type: "text", text: "Now works" }], time: { created: 10, completed: 20 } }],
    cursor: {},
  }))
  host.emit.session(makeSession({ version: 1, messagesVersion: 2 }))
  await flush()

  assert.equal(sessionState.replyCompleted(), false)
  await flush()
  assert.equal(sessionState.replyCompleted(), true)
  assert.equal(sessionState.replyCompleted(), true)
  assert.equal(host.calls.request.filter(call => call.path.includes("/message")).length, 2)

  sessionState.dispose()
})

test("a queue, permission, question or form event makes state undefined at once and refreshes the cache", async () => {
  const host = createFakeHost()
  const session = setupHealthySession(host)
  const sessionState = createSessionState(host)
  host.emit.routed(session)
  await flush()

  assert.ok(sessionState.state("", true))

  // Event for another session must not disturb the current session's cache.
  host.emit.event({ type: "session.inbox.enqueued", serverId: "local", data: { sessionID: "other-session" } })
  assert.ok(sessionState.state("", true))

  const refreshInbox = deferred<HostResponse>()
  host.respond.request(/^\/api\/session\/sess-1\/inbox$/, refreshInbox.promise)

  host.emit.event({ type: "session.inbox.enqueued", serverId: "local", data: { sessionID: "sess-1" } })
  assert.equal(sessionState.state("", true), undefined)

  refreshInbox.resolve(okJson({ data: [{ id: "q1", type: "user", delivery: "queue" }] }))
  await flush()
  assert.equal(sessionState.state("", true), undefined)

  const refreshForm = deferred<HostResponse>()
  host.respond.request(/^\/api\/session\/sess-1\/inbox$/, okJson({ data: [] }))
  host.respond.request(/^\/api\/session\/sess-1\/form$/, refreshForm.promise)

  host.emit.event({ type: "form.cancelled", serverId: "local", data: { id: "frm_1", sessionID: "sess-1" } })
  assert.equal(sessionState.state("", true), undefined)

  refreshForm.resolve(okJson({ data: [] }))
  await flush()
  assert.ok(sessionState.state("", true))

  const refreshPerm = deferred<HostResponse>()
  host.respond.request(/^\/api\/session\/sess-1\/permission$/, refreshPerm.promise)
  host.emit.event({ type: "permission.asked", serverId: "local", data: { id: "per_1", sessionID: "sess-1" } })
  assert.equal(sessionState.state("", true), undefined)

  refreshPerm.resolve(okJson({ data: [{ id: "per_1", sessionID: "sess-1" }] }))
  await flush()
  assert.equal(sessionState.state("", true), undefined)

  // form.created carries sessionID nested under data.form.sessionID in v2.6.1.
  const refreshFormCreated = deferred<HostResponse>()
  host.respond.request(/^\/api\/session\/sess-1\/permission$/, okJson({ data: [] }))
  host.respond.request(/^\/api\/session\/sess-1\/form$/, refreshFormCreated.promise)
  host.emit.event({ type: "form.created", serverId: "local", data: { form: { id: "frm_2", sessionID: "sess-1" } } })
  assert.equal(sessionState.state("", true), undefined)

  refreshFormCreated.resolve(okJson({ data: [{ id: "frm_2", sessionID: "sess-1" }] }))
  await flush()
  assert.equal(sessionState.state("", true), undefined)

  sessionState.dispose()
})

test("rejecting request fails closed and dispose stops listeners", async () => {
  const host = createFakeHost({
    server: {
      async request() {
        throw new Error("network down")
      },
    },
  })
  const sessionState = createSessionState(host)
  let invalidations = 0
  sessionState.onInvalidate(() => {
    invalidations += 1
  })
  host.emit.routed(makeSession())
  await flush()

  assert.equal(sessionState.state("", true), undefined)
  assert.equal(sessionState.replyCompleted(), false)
  await flush()
  assert.equal(sessionState.replyCompleted(), false)

  const beforeDispose = invalidations
  sessionState.dispose()
  host.emit.event({ type: "config.updated", serverId: "local" })
  host.emit.routed(undefined)
  assert.equal(invalidations, beforeDispose)
  assert.equal(sessionState.state("", true), undefined)
  assert.equal(sessionState.target(), undefined)
})

test("the local default location arriving later fires onInvalidate", async () => {
  const host = createFakeHost()
  const pendingLocation = deferred<HostResponse>()
  host.respond.request(/^\/api\/location$/, pendingLocation.promise)

  const sessionState = createSessionState(host)
  let invalidations = 0
  sessionState.onInvalidate(() => {
    invalidations += 1
  })

  assert.equal(sessionState.target(), undefined)
  assert.equal(sessionState.scope(), undefined)
  assert.equal(invalidations, 0)

  pendingLocation.resolve(okJson({
    directory: "/late-default",
    project: { id: "p1", directory: "/late-default", canonical: "/late-default" },
  }))
  await flush()

  assert.equal(invalidations, 1)
  assert.deepEqual(sessionState.target(), { server: "local", directory: "/late-default", local: true })
  assert.equal(sessionState.scope(), JSON.stringify(["local", "/late-default"]))

  sessionState.dispose()
})

test("onInvalidate passes the reason for events, route changes, server changes, and default location", async () => {
  const host = createFakeHost()
  const pendingLocation = deferred<HostResponse>()
  host.respond.request(/^\/api\/location$/, pendingLocation.promise)

  const sessionState = createSessionState(host)
  const reasons: Array<string | undefined> = []
  sessionState.onInvalidate(reason => {
    reasons.push(reason)
  })

  pendingLocation.resolve(okJson({ directory: "/default" }))
  await flush()

  host.emit.routed(setupHealthySession(host))
  await flush()
  host.emit.servers([{ key: "local", isLocal: true, current: true }])
  host.emit.event({ type: "config.updated", serverId: "local" })
  host.emit.event({ type: "plugin.updated", serverId: "local" })

  assert.deepEqual(reasons, ["location", "routed", "servers", "config.updated", "plugin.updated"])

  sessionState.dispose()
})
