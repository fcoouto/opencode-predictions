import { test } from "node:test"
import assert from "node:assert/strict"
import { createGUISetupAPI } from "../src/setup-gui-api.ts"
import { rpcID } from "../src/adapters/desktop-rpc.ts"
import type { HostResponse } from "../src/adapters/desktop-host.ts"
import type { ContextFileStatus, SaveResult, SetupPreview, SetupSnapshot } from "../src/setup.ts"
import { resolvePreferences } from "../src/preferences.ts"
import { createFakeHost, type FakeHost, type FakeHostOverrides } from "./desktop-fake-host.ts"

const signal = () => new AbortController().signal

const snapshot: SetupSnapshot = {
  revision: "revision-one",
  activeRevision: "revision-one",
  scope: "global",
  source: "/server/predictions.json",
  writable: true,
  fields: {},
  overrides: {},
  origins: resolvePreferences({}).origins,
  effective: {
    enabled: true,
    automatic: true,
    escalation: "manual",
    timeoutMs: 30000,
    contextTurns: 3,
    debug: false,
    includeGithubPRContext: false,
  },
  serviceVersion: "service-one",
  catalog: [],
  issues: [],
}

const okRpc = (output: unknown): HostResponse => ({
  ok: true,
  status: 200,
  json: { output },
  text: JSON.stringify({ output }),
})

const errRpc = (type: string, message: string, status = 400): HostResponse => ({
  ok: false,
  status,
  json: { _tag: "RpcError", type, message },
  text: JSON.stringify({ _tag: "RpcError", type, message }),
  error: message,
})

function hostWithSequence(
  sequences: Record<string, (HostResponse | Promise<HostResponse>)[]>,
  overrides: FakeHostOverrides = {},
): FakeHost {
  const host = createFakeHost({
    servers: {
      list: () => [
        { key: "local", isLocal: true, current: false },
        { key: "remote", isLocal: false, current: true },
      ],
    },
    ...overrides,
  })
  const origRpc = host.server.rpc
  host.server.rpc = async (id, method, input, options) => {
    const queue = sequences[method]
    if (queue && queue.length > 0) {
      host.respond.rpc(method, queue.shift()!)
    }
    return origRpc(id, method, input, options)
  }
  return host
}

test("reads the snapshot and retries while the server plugin is mounting", async () => {
  const context: ContextFileStatus = {
    set: true,
    path: "~/notes.md",
    absolute: "/home/fixture/notes.md",
    managed: false,
    state: "ok",
    bytes: 12,
  }
  const host = hostWithSequence({
    settingsV2: [
      errRpc("rpc.unavailable", "RPC is starting.", 500),
      okRpc(snapshot),
    ],
    contextFileStatus: [
      errRpc("rpc.unavailable", "RPC is starting.", 500),
      okRpc(context),
    ],
  })
  const api = createGUISetupAPI(host, { server: "remote", directory: "/proj" })

  assert.deepEqual(await api.read(signal()), snapshot)
  assert.deepEqual(await api.contextStatus!(signal()), context)
  assert.equal(host.calls.rpc.filter(c => c.method === "settingsV2").length, 2)
  assert.equal(host.calls.rpc.filter(c => c.method === "contextFileStatus").length, 2)
})

test("read does not retry method_not_found or invalid_input", async () => {
  for (const type of ["rpc.method_not_found", "rpc.invalid_input"]) {
    const host = hostWithSequence({
      settingsV2: [errRpc(type, `Failed: ${type}`)],
    })
    const api = createGUISetupAPI(host, { server: "remote", directory: "/proj" })
    await assert.rejects(api.read(signal()), error => error instanceof Error && "type" in error && error.type === type)
    assert.equal(host.calls.rpc.length, 1)
  }
})

test("maps an old server to unsupported and other failures to unavailable", async () => {
  const host = hostWithSequence({
    contextFileStatus: [
      errRpc("rpc.method_not_found", "Unknown RPC method: contextFileStatus"),
      errRpc("rpc.internal", "Internal failure", 500),
    ],
  })
  const api = createGUISetupAPI(host, { server: "remote", directory: "/proj" })

  assert.equal(await api.contextStatus!(signal()), "unsupported")
  assert.equal(await api.contextStatus!(signal()), "unavailable")

  const goneHost = createFakeHost({ servers: { list: () => [] } })
  const gone = createGUISetupAPI(goneHost, { server: "remote", directory: "/proj" })
  assert.equal(await gone.contextStatus!(signal()), "unavailable")
  assert.equal(goneHost.calls.rpc.length, 0)
})

test("save is bounded by 12 seconds and aborts the host task", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const timeoutCalls: number[] = []
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeoutCalls.push(ms)
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms)
    return controller.signal
  })

  const host = createFakeHost()
  host.respond.rpc("saveSettings", new Promise(() => {}))
  const api = createGUISetupAPI(host, { server: "local", directory: "/w" })

  const pending = api.save({ revision: "revision-one", fields: { debug: true } }, signal())
  await Promise.resolve()
  t.mock.timers.tick(11999)
  assert.equal(host.calls.cancelled, 0)

  t.mock.timers.tick(1)
  await assert.rejects(pending, error => error instanceof Error && error.name === "TimeoutError")
  assert.deepEqual(timeoutCalls, [12000])
  assert.equal(host.calls.cancelled, 1)

  const callerAbort = new AbortController()
  const reason = new Error("dialog closed")
  const pendingAborted = api.save({ revision: "revision-one", fields: { debug: false } }, callerAbort.signal)
  callerAbort.abort(reason)
  await assert.rejects(pendingAborted, error => error === reason)
  assert.equal(host.calls.cancelled, 2)
})

test("a target pinned to one server never calls another", async () => {
  let servers = [
    { key: "local", isLocal: true, current: false },
    { key: "remote", isLocal: false, current: true },
  ]
  const preview: SetupPreview = { groups: [], issues: [] }
  const saved: SaveResult = { kind: "saved_not_active", revision: "revision-two", message: "Saved on disk." }
  const context: ContextFileStatus = { set: false }

  const host = hostWithSequence(
    {
      settingsV2: [okRpc(snapshot)],
      previewSettings: [okRpc(preview)],
      contextFileStatus: [okRpc(context)],
      saveSettings: [okRpc(saved)],
    },
    { servers: { list: () => servers } },
  )
  const target = { server: "remote", directory: "/remote-project" }
  const api = createGUISetupAPI(host, target)

  target.server = "local"
  target.directory = "/other-project"
  servers = [
    { key: "local", isLocal: true, current: true },
    { key: "remote", isLocal: false, current: false },
  ]
  host.emit.routed({
    id: "sess-local",
    serverId: "local",
    directory: "/local-project",
    version: 1,
    messagesVersion: 1,
  })

  assert.deepEqual(await api.read(signal()), snapshot)
  assert.deepEqual(await api.preview({ debug: true }, signal()), preview)
  assert.deepEqual(await api.contextStatus!(signal()), context)
  assert.deepEqual(await api.save({ revision: "revision-one", fields: { debug: true } }, signal()), saved)

  assert.equal(host.calls.rpc.length, 4)
  assert.equal(host.calls.request.length, 0)
  for (const call of host.calls.rpc) {
    assert.equal(call.rpcID, rpcID)
    assert.equal(call.options?.server, "remote")
    assert.equal(call.options?.directory, "/remote-project")
  }
  assert.deepEqual(host.calls.rpc.map(c => c.method), ["settingsV2", "previewSettings", "contextFileStatus", "saveSettings"])
  assert.deepEqual(host.calls.rpc[0].input, {})
  assert.deepEqual(host.calls.rpc[1].input, { fields: { debug: true } })
  assert.deepEqual(host.calls.rpc[2].input, {})
  assert.deepEqual(host.calls.rpc[3].input, { revision: "revision-one", fields: { debug: true } })
})
