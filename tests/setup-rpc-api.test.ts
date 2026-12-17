import { test } from "node:test"
import assert from "node:assert/strict"
import { createTUISetupAPI } from "../src/setup-tui-api.ts"
import { createGUISetupAPI } from "../src/setup-gui-api.ts"
import { createFakeHost } from "./desktop-fake-host.ts"
import { createSetupEditor, type SaveResult, type SetupPreview, type SetupSnapshot } from "../src/setup.ts"
import { resolvePreferences } from "../src/preferences.ts"
import fs from "node:fs/promises"
import net from "node:net"
import { syncBuiltinESMExports } from "node:module"
import { Predictions } from "../src/rpc.ts"
import { JsonSchema, Schema, SchemaRepresentation } from "effect"

test("saveSettings input accepts only a top-level managed or none context file choice", () => {
  assert.deepEqual(Predictions.methods.saveSettings.input.properties.contextFile, { enum: ["managed", "none"] })
})

test("contextFileStatus takes no input and its output rejects extra keys and unknown states", () => {
  assert.deepEqual(Predictions.methods.contextFileStatus.input, { type: "object", additionalProperties: false })
  const read = Schema.decodeUnknownSync(SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(Predictions.methods.contextFileStatus.output)) as Schema.Codec<unknown>, { onExcessProperty: "error" })
  read({ set: false })
  read({ set: true, path: "~/predictions-context.md", absolute: "/home/x/predictions-context.md", managed: true, state: "ok", bytes: 3 })
  read({ set: true, path: "relative.md", absolute: "", managed: false, state: "unreadable" })
  assert.throws(() => read({ set: false, path: "x" }))
  assert.throws(() => read({ set: true, path: "x", absolute: "", managed: false, state: "unreadable", contents: "secret" }))
  assert.throws(() => read({ set: true, path: "x", absolute: "", managed: false, state: "deleted" }))
})

const snapshot: SetupSnapshot = {
  revision: "r1", activeRevision: "r1", scope: "global", source: "/remote/predictions.json", writable: true,
  fields: {}, overrides: {}, origins: resolvePreferences({}).origins,
  effective: { enabled: true, automatic: true, escalation: "manual", timeoutMs: 30000, contextTurns: 3, debug: false, includeGithubPRContext: false },
  serviceVersion: "one", catalog: [], issues: [],
}
const preview: SetupPreview = { groups: [], issues: [] }
const saved: SaveResult = { kind: "saved_not_active", revision: "r2", message: "Saved on disk." }
const signal = () => new AbortController().signal

for (const host of ["CLI", "Desktop"] as const) {
  test(`${host} cannot edit a server that only offers the legacy settings RPC`, async () => {
    let writes = 0
    const location = { directory: "/project" }
    const api = host === "CLI"
      ? createTUISetupAPI({
        client: { rpc: () => ({ settings: async () => structuredClone(snapshot), saveSettings: async () => { writes++; return saved } }) },
      } as any, location)
      : (() => {
        const fakeHost = createFakeHost({
          servers: { list: () => [{ key: "remote", isLocal: false, current: true }] },
        })
        const origRpc = fakeHost.server.rpc
        fakeHost.server.rpc = async (rpcID, method, input, options) => {
          if (method === "saveSettings") writes++
          return origRpc(rpcID, method, input, options)
        }
        fakeHost.respond.rpc("settings", { ok: true, status: 200, json: { output: structuredClone(snapshot) }, text: "" })
        fakeHost.respond.rpc("settingsV2", {
          ok: false,
          status: 400,
          json: { _tag: "RpcError", type: "rpc.method_not_found", message: "Unknown RPC method: settingsV2" },
          text: "",
          error: "Unknown RPC method: settingsV2",
        })
        fakeHost.respond.rpc("contextFileStatus", {
          ok: false,
          status: 400,
          json: { _tag: "RpcError", type: "rpc.method_not_found", message: "Unknown RPC method: contextFileStatus" },
          text: "",
          error: "Unknown RPC method: contextFileStatus",
        })
        fakeHost.respond.rpc("saveSettings", { ok: true, status: 200, json: { output: saved }, text: "" })
        return createGUISetupAPI(fakeHost, { server: "remote", directory: location.directory })
      })()
    const editor = createSetupEditor(api, () => {})
    await editor.load()
    assert.equal(editor.state().snapshot, undefined)
    editor.resetPreferences()
    assert.equal((await editor.save()).kind, "failed")
    assert.equal(writes, 0)
    editor.dispose()
  })

  function fixture() {
    const calls: unknown[][] = []
    const rpc = { settingsV2: async () => structuredClone(snapshot), previewSettings: async () => preview,
      saveSettings: async (...args: unknown[]) => { calls.push(args); return saved } }
    if (host === "CLI") {
      let client = { rpc: () => rpc }
      let mainCalls = 0
      const ctx = { get client() { return client }, servers: { get: () => ({ client }) }, main() { mainCalls++; throw new Error("Do not use IPC") } }
      const location = { directory: "/project", workspaceID: "workspace" }
      const api = createTUISetupAPI(ctx as any, location)
      return { api, rpc, calls, location, replace() { client = { rpc: () => rpc } }, mainCalls: () => mainCalls }
    }
    let servers = [{ key: "remote", isLocal: false, current: true }]
    let mainCalls = 0
    const fakeHost = createFakeHost({
      servers: { list: () => servers },
      server: {
        async request() {
          mainCalls++
          throw new Error("Do not use HTTP request")
        },
        async rpc(rpcID, method, input, options) {
          fakeHost.calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
          const fn = (rpc as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>)[method]
          if (!fn) {
            return {
              ok: false,
              status: 400,
              json: { _tag: "RpcError", type: "rpc.method_not_found", message: `Unknown RPC method: ${method}` },
              text: "",
              error: `Unknown RPC method: ${method}`,
            }
          }
          try {
            const output = await fn(input, { location: { directory: options?.directory }, ...options })
            return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) }
          } catch (error: unknown) {
            if (error && typeof error === "object" && "type" in error && typeof error.type === "string") {
              const message = error instanceof Error ? error.message : error.type
              return { ok: false, status: 400, json: { _tag: "RpcError", type: error.type, message }, text: "", error: message }
            }
            throw error
          }
        },
      },
    })
    const location = { directory: "/project", workspaceID: "workspace" }
    const api = createGUISetupAPI(fakeHost, { server: "remote", directory: location.directory })
    return {
      api,
      rpc,
      calls,
      location,
      replace() { servers = [] },
      mainCalls: () => mainCalls,
    }
  }
  test(`ordinary ${host} Save uses only its selected RPC client`, async t => {
    const f = fixture()
    const deny = () => { throw new Error("Client touched local files or sockets") }
    t.mock.method(fs, "open", deny); t.mock.method(fs, "readFile", deny); t.mock.method(net, "createConnection", deny)
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    f.location.directory = "/changed-after-open"
    assert.equal((await f.api.read(signal())).writable, true)
    await f.api.preview({}, signal())
    assert.deepEqual(await f.api.save({ revision: "r1", fields: { debug: true } }, signal()), saved)
    assert.equal(f.calls.length, 1)
    if (host === "CLI") assert.deepEqual((f.calls[0][1] as any).location, { directory: "/project", workspaceID: "workspace" })
    else {
      assert.equal((f.calls[0][1] as any).server, "remote")
      assert.equal((f.calls[0][1] as any).directory, "/project")
    }
    assert.equal(f.mainCalls(), 0)
  })
  test(`${host} rejects a client change during read and before Save without retargeting`, async () => {
    const f = fixture()
    let finish!: (value: SetupSnapshot) => void
    f.rpc.settingsV2 = () => new Promise(resolve => { finish = resolve })
    const pending = f.api.read(signal())
    await new Promise(resolve => setTimeout(resolve, 0))
    f.replace(); finish(snapshot)
    await assert.rejects(pending, /target changed/)
    await assert.rejects(f.api.save({ revision: "r1", fields: { debug: true } }, signal()), /target changed/)
    assert.equal(f.calls.length, 0)
  })
  for (const outcome of ["a status", "method not found"] as const) test(`${host} does not accept ${outcome} from a client replaced while the context status was pending`, async () => {
    const f = fixture()
    let finish!: () => void
    const reads: unknown[][] = []
    const answered = new Promise<void>(resolve => { finish = resolve })
    Object.assign(f.rpc, { contextFileStatus: async (...args: unknown[]) => {
      reads.push(args)
      await answered
      if (outcome === "method not found") throw Object.assign(new Error("method not found"), { type: "rpc.method_not_found" })
      return { set: false }
    } })
    const pending = f.api.contextStatus!(signal())
    await new Promise(resolve => setTimeout(resolve, 0))
    f.replace(); finish()
    assert.equal(await pending, "unavailable", "the earlier client says nothing about this target")
    assert.equal(reads.length, 1, "the read is not repeated against the new client")
  })
  test(`${host} still reports a context status and an old server from an unchanged client`, async () => {
    const f = fixture()
    Object.assign(f.rpc, { contextFileStatus: async () => ({ set: false }) })
    assert.deepEqual(await f.api.contextStatus!(signal()), { set: false })
    Object.assign(f.rpc, { contextFileStatus: async () => { throw Object.assign(new Error("method not found"), { type: "rpc.method_not_found" }) } })
    assert.equal(await f.api.contextStatus!(signal()), "unsupported")
  })
  test(`${host} preserves the draft after target replacement and never repeats Save`, async () => {
    const f = fixture(), editor = createSetupEditor(f.api, () => {})
    await editor.load()
    editor.change({ debug: true })
    f.replace()
    assert.equal((await editor.save()).kind, "failed")
    assert.equal(editor.state().fields.debug, true)
    assert.equal(editor.state().dirty, true)
    assert.equal(f.calls.length, 0)
    editor.dispose()
  })
  test(`${host} treats a changed acknowledgement as ambiguous after one dispatched Save`, async () => {
    const f = fixture()
    const save = f.rpc.saveSettings
    f.rpc.saveSettings = async (...args) => { const result = await save(...args); f.replace(); return result }
    await assert.rejects(f.api.save({ revision: "r1", fields: { debug: true } }, signal()), /target changed/)
    assert.equal(f.calls.length, 1)
  })
}
