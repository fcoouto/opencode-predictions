import { test } from "node:test"
import assert from "node:assert/strict"
import { Predictions } from "../src/rpc.ts"
import { callRpc, onProgress, rpcID, RpcError } from "../src/adapters/desktop-rpc.ts"
import { createFakeHost } from "./desktop-fake-host.ts"

test("rpc sends location as directory and the input untouched", async () => {
  const host = createFakeHost()
  const input = { sessionID: "sess-123", completion: 42, requestID: "req-1", manual: true }
  host.respond.rpc("predict", { ok: true, status: 200, json: { output: { text: "next" } }, text: '{"output":{"text":"next"}}' })

  await callRpc(host, "predict", input, { server: "remote-1", directory: "/w", signal: new AbortController().signal, timeoutSeconds: 45 })

  assert.equal(host.calls.rpc.length, 1)
  assert.equal(host.calls.rpc[0].rpcID, rpcID)
  assert.equal(host.calls.rpc[0].method, "predict")
  assert.deepEqual(host.calls.rpc[0].input, input)
  assert.deepEqual(host.calls.rpc[0].options, { server: "remote-1", directory: "/w", timeout: 45 })
})

test("rpc maps success to the output", async () => {
  const host = createFakeHost()
  const output = { text: "Run the tests", modelName: "gpt-5" }
  host.respond.rpc("predict", { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) })

  const result = await callRpc(host, "predict", { sessionID: "sess-1", completion: 1, requestID: "r1" }, {
    server: "local",
    directory: "/w",
    signal: new AbortController().signal,
  })

  assert.deepEqual(result, output)
})

test("rpc maps transport failure to rpc.unavailable", async () => {
  const host = createFakeHost()
  host.respond.rpc("status", { ok: false, status: 0, text: "", error: "connection refused" })

  await assert.rejects(
    callRpc(host, "status", {}, { server: "local", directory: "/w", signal: new AbortController().signal }),
    (error: unknown) => {
      assert.ok(error instanceof RpcError)
      assert.equal(error.type, "rpc.unavailable")
      assert.equal(error.message, "connection refused")
      return true
    },
  )
})

test("rpc maps an unknown method to rpc.method_not_found", async () => {
  const host = createFakeHost()
  host.respond.rpc("nope", {
    ok: false,
    status: 400,
    json: { _tag: "RpcError", type: "rpc.method_not_found", message: "Unknown RPC method: nope" },
    text: '{"_tag":"RpcError","type":"rpc.method_not_found","message":"Unknown RPC method: nope"}',
    error: "Unknown RPC method: nope",
  })

  await assert.rejects(
    callRpc(host, "nope", {}, { server: "local", directory: "/w", signal: new AbortController().signal }),
    (error: unknown) => {
      assert.ok(error instanceof RpcError)
      assert.equal(error.type, "rpc.method_not_found")
      assert.equal(error.message, "Unknown RPC method: nope")
      return true
    },
  )
})

test("rpc preserves server error type and data and maps unrecognized failures to rpc.unavailable", async () => {
  const host = createFakeHost()
  host.respond.rpc("status", {
    ok: false,
    status: 400,
    json: { _tag: "RpcError", type: "rpc.invalid_input", message: "Invalid input", data: { path: "extra" } },
    text: "",
    error: "Invalid input",
  })

  await assert.rejects(
    callRpc(host, "status", { extra: 1 }, { server: "local", directory: "/w", signal: new AbortController().signal }),
    (error: unknown) => {
      assert.ok(error instanceof RpcError)
      assert.equal(error.type, "rpc.invalid_input")
      assert.deepEqual(error.data, { path: "extra" })
      return true
    },
  )

  host.respond.rpc("status", { ok: false, status: 502, text: "Bad Gateway", error: "Bad Gateway" })
  await assert.rejects(
    callRpc(host, "status", {}, { server: "local", directory: "/w", signal: new AbortController().signal }),
    (error: unknown) => error instanceof RpcError && error.type === "rpc.unavailable",
  )

  host.respond.rpc("status", { ok: true, status: 200, text: "not json" })
  await assert.rejects(
    callRpc(host, "status", {}, { server: "local", directory: "/w", signal: new AbortController().signal }),
    (error: unknown) => error instanceof RpcError && error.type === "rpc.unavailable",
  )
})

test("rpc abort rejects with the signal reason and cancels the host task", async () => {
  const host = createFakeHost()
  const controller = new AbortController()
  const reason = new Error("user typed")
  host.respond.rpc("predict", new Promise(() => {}))

  const pending = callRpc(host, "predict", { sessionID: "sess-1", completion: 1, requestID: "r1" }, {
    server: "local",
    directory: "/w",
    signal: controller.signal,
  })
  controller.abort(reason)

  await assert.rejects(pending, error => error === reason)
  assert.equal(host.calls.cancelled, 1)

  const preAborted = new AbortController()
  preAborted.abort("already aborted")
  await assert.rejects(
    callRpc(host, "status", {}, { server: "local", directory: "/w", signal: preAborted.signal }),
    error => error === "already aborted",
  )
})

test("progress listener filters to rpc.fcoouto.predictions.progress on the given server", () => {
  const host = createFakeHost()
  const received: unknown[] = []
  const off = onProgress(host, "srv-a", data => received.push(data))

  host.emit.event({
    type: "rpc.fcoouto.predictions.progress",
    serverId: "srv-b",
    data: { requestID: "r1", sessionID: "s1", message: "wrong server", eventLocation: "/w" },
  })
  host.emit.event({
    type: "rpc.fcoouto.predictions.other",
    serverId: "srv-a",
    data: { requestID: "r1", sessionID: "s1", message: "wrong type", eventLocation: "/w" },
  })
  host.emit.event({
    type: "rpc.fcoouto.predictions.progress.extra",
    serverId: "srv-a",
    data: { requestID: "r1", sessionID: "s1", message: "wrong suffix", eventLocation: "/w" },
  })
  host.emit.event({
    type: "rpc.fcoouto.predictions.progress",
    serverId: "srv-a",
    data: { requestID: "r1", sessionID: "s1", message: "trying model", modelName: "claude", notice: { code: "x" }, eventLocation: "/w" },
  })

  assert.deepEqual(received, [
    { requestID: "r1", sessionID: "s1", message: "trying model", modelName: "claude", notice: { code: "x" } },
  ])

  off()
  host.emit.event({
    type: "rpc.fcoouto.predictions.progress",
    serverId: "srv-a",
    data: { requestID: "r2", sessionID: "s1", message: "after off", eventLocation: "/w" },
  })
  assert.equal(received.length, 1)
})

test("rpcID matches the server contract", () => {
  assert.equal(rpcID, Predictions.id)
})
