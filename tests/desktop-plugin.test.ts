import { test } from "node:test"
import assert from "node:assert/strict"
import { startDesktopPlugin } from "../src/desktop-plugin.ts"
import { feedbackRevision, pluginVersion } from "../src/feedback.ts"
import type { DesktopHost, HostResponse, HostSession } from "../src/adapters/desktop-host.ts"
import { createFakeHost, type FakeHostOverrides } from "./desktop-fake-host.ts"

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const waitMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await waitMs(10)
  }
  assert.fail(`Timed out waiting for: ${label}`)
}

function okJson(json: unknown): HostResponse {
  return { ok: true, status: 200, json, text: JSON.stringify(json) }
}

function rpcOk(output: unknown): HostResponse {
  return okJson({ output })
}

function rpcErr(type: string, message: string, status = 400): HostResponse {
  return {
    ok: false,
    status,
    json: { _tag: "RpcError", type, message },
    text: JSON.stringify({ _tag: "RpcError", type, message }),
    error: message,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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
  messages?: unknown[]
} = {}) {
  const session = options.session ?? makeSession()
  host.respond.request(/^\/api\/location$/, okJson({
    directory: "/default",
    project: { id: "proj-1", directory: "/default", canonical: "/default" },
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
  host.respond.request(new RegExp(`^/api/session/${session.id}/inbox$`), okJson({ data: [] }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/form$`), okJson({ data: [] }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/permission$`), okJson({ data: [] }))
  host.respond.request(new RegExp(`^/api/session/${session.id}/message(\\?|$)`), okJson({
    data: options.messages ?? [
      { id: "m2", type: "idle", outcome: "succeeded", time: { created: 200 } },
      { id: "m1", type: "assistant", content: [{ type: "text", text: "Done." }], time: { created: 100, completed: 199 } },
    ],
    cursor: {},
  }))
  return session
}

type CommandSpec = {
  id: string
  title: string
  group?: string
  keywords?: string
  bind?: string
  editable?: boolean
  hidden?: boolean
  run(): unknown
}

type DialogSpec = {
  id: string
  title: string
  render(data: Record<string, unknown>): unknown
}

function createHarness(overrides: FakeHostOverrides = {}) {
  const commands = new Map<string, CommandSpec>()
  const dialogs = new Map<string, DialogSpec>()
  const pages = new Map<string, any>()
  const openedDialogs: { id: string; data: Record<string, unknown> }[] = []
  const openedSettings: string[] = []
  const dismissedToasts: number[] = []
  let closedDialogs = 0

  const baseToastCalls: Parameters<DesktopHost["toast"]>[0][] = []
  const host = createFakeHost({
    ...overrides,
    dialogs: {
      open: (id, data) => {
        openedDialogs.push({ id, data: data ?? {} })
      },
      close: () => {
        closedDialogs += 1
      },
      ...overrides.dialogs,
    },
    layout: {
      openSettings: page => {
        openedSettings.push(page)
      },
      ...overrides.layout,
    },
    toast: overrides.toast ?? (spec => {
      const index = baseToastCalls.length
      baseToastCalls.push(spec)
      host.calls.toasts.push(spec)
      return {
        dismiss: () => {
          dismissedToasts.push(index)
        },
      }
    }),
  })

  const mount = () =>
    startDesktopPlugin(host, {
      command: spec => {
        commands.set(spec.id, spec)
      },
      dialog: spec => {
        dialogs.set(spec.id, spec)
      },
      page: spec => {
        pages.set(spec.id, spec)
      },
    })

  return {
    host,
    commands,
    dialogs,
    pages,
    openedDialogs,
    openedSettings,
    dismissedToasts,
    get closedDialogs() {
      return closedDialogs
    },
    mount,
  }
}

type FakeUiNode = { kind: string; props: Record<string, any>; children: unknown[] }

function walkNodes(node: unknown, visit: (n: FakeUiNode) => void) {
  if (!node || typeof node !== "object") return
  const candidate = node as Partial<FakeUiNode>
  if (typeof candidate.kind === "string") {
    visit(candidate as FakeUiNode)
    for (const child of candidate.children ?? []) walkNodes(child, visit)
  }
}

function collectText(node: unknown): string[] {
  const texts: string[] = []
  walkNodes(node, n => {
    if (typeof n.props === "string") texts.push(n.props)
  })
  return texts
}

test("registers both acceptance shortcuts without adding them to the palette", () => {
  const h = createHarness()
  const plugin = h.mount()
  try {
    assert.deepEqual([...h.commands.keys()].sort(), ["accept", "accept-right", "request", "request-shortcut", "setup", "status"])

    for (const [id, bind, title] of [
      ["accept", "tab", "Accept prompt prediction"],
      ["accept-right", "right", "Accept prompt prediction (Right Arrow)"],
    ]) {
      const accept = h.commands.get(id)!
      assert.equal(accept.title, title)
      assert.equal(accept.bind, bind)
      assert.equal(accept.editable, true)
      assert.equal(accept.hidden, true)
    }

    const shortcut = h.commands.get("request-shortcut")!
    assert.equal(shortcut.title, "Predict next prompt")
    assert.equal(shortcut.bind, "alt+shift+p")
    assert.equal(shortcut.editable, true)
    assert.equal(shortcut.hidden, true)

    const request = h.commands.get("request")!
    assert.equal(request.title, "Predict next prompt")
    assert.equal(request.group, "Predictions")
    assert.equal(request.hidden, undefined)
    assert.equal(request.bind, undefined)

    const status = h.commands.get("status")!
    assert.equal(status.title, "Prediction status and preview")
    assert.equal(status.group, "Predictions")
    assert.equal(status.hidden, undefined)

    const setup = h.commands.get("setup")!
    assert.equal(setup.title, "Predictions Setup")
    assert.equal(setup.group, "Predictions")
    assert.equal(setup.keywords, "settings configure models")
    assert.equal(setup.hidden, undefined)

    const dialog = h.dialogs.get("prediction-status")
    assert.ok(dialog)
    assert.equal(dialog.title, "Prediction status and preview")
  } finally {
    plugin.dispose()
  }
})

for (const [key, id] of [["Tab", "accept"], ["Right Arrow", "accept-right"]]) test(`${key} inserts the full prediction requested for historical state`, async () => {
  const revision = Date.now() - 86_400_000
  const h = createHarness()
  const session = setupHealthySession(h.host, {
    session: makeSession({ id: "ses_old", directory: "/project" }),
    info: { time: { created: 10, updated: revision } },
  })
  h.host.respond.rpc("status", rpcOk({
    enabled: true,
    automatic: true,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
  }))
  h.host.respond.rpc("predict", rpcOk({ text: "Continue the old conversation.\nKeep formatting." }))
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await waitUntil(() => h.host.calls.rpc.some(c => c.method === "status"), "status RPC")
    await waitMs(150)

    assert.equal(h.host.calls.rpc.filter(c => c.method === "predict").length, 0)
    const accept = h.commands.get(id)!
    assert.ok(accept)
    assert.equal(accept.run(), false)

    const shortcutResult = h.commands.get("request-shortcut")!.run()
    assert.notEqual(shortcutResult, false)

    await waitUntil(
      () => h.host.calls.ghost.some(([text, kind]) => kind === "suggestion" && typeof text === "string"),
      "suggestion ghost",
    )

    const predictCalls = h.host.calls.rpc.filter(c => c.method === "predict")
    assert.equal(predictCalls.length, 1)
    assert.deepEqual(predictCalls[0].options, { server: "local", directory: "/project" })
    const input = predictCalls[0].input as Record<string, unknown>
    assert.equal(input.sessionID, "ses_old")
    assert.equal(input.completion, revision)
    assert.equal(input.manual, true)
    assert.equal(typeof input.requestID, "string")
    assert.equal(h.host.composer.text(), "")

    assert.equal(accept.run(), undefined)
    assert.equal(h.host.composer.text(), "Continue the old conversation.\nKeep formatting.")
    assert.deepEqual(h.host.calls.inserted, ["Continue the old conversation.\nKeep formatting."])
    assert.equal(accept.run(), false)
  } finally {
    plugin.dispose()
  }
})

test("config and plugin events invalidate a showing suggestion before Tab can accept", async () => {
  for (const eventType of ["config.updated", "plugin.updated"]) {
    const h = createHarness()
    let enabled = true
    const session = setupHealthySession(h.host)
    h.host.server.rpc = async (rpcID, method, input, options) => {
      h.host.calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
      if (method === "status") {
        return rpcOk({ enabled, automatic: true, debug: false, timeoutMs: 8000, contextTurns: 3, version: "one", warnings: [] })
      }
      if (method === "predict") return rpcOk({ text: "Old suggestion" })
      return { ok: false, status: 0, text: "" }
    }
    h.host.emit.routed(session)

    const plugin = h.mount()
    try {
      await waitUntil(
        () => h.host.calls.ghost.some(([text, kind]) => text === "Old suggestion" && kind === "suggestion"),
        `suggestion before ${eventType}`,
      )

      // Unrelated server's event does not invalidate.
      h.host.emit.event({ type: eventType, serverId: "remote-other" })
      assert.equal(h.host.calls.ghost.at(-1)?.[0], "Old suggestion")

      enabled = false
      h.host.emit.event({ type: eventType, serverId: "local" })

      const claimedTab = h.commands.get("accept")!.run()
      assert.equal(claimedTab, false)
      assert.equal(h.host.composer.text(), "")
      assert.deepEqual(h.host.calls.inserted, [])
      assert.deepEqual(h.host.calls.ghost.at(-1), [undefined, "suggestion"])
    } finally {
      plugin.dispose()
    }
  }
})

test("error toasts offer Open Predictions Setup or Open prediction status, persist when the notice is persistent, and are dismissed on clear", async () => {
  let mode: "models_required" | "private_error" | "healthy" = "models_required"
  const h = createHarness({
    server: {
      async rpc(rpcID, method, input, options) {
        h.host.calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
        if (method === "status") {
          if (mode === "private_error") return { ok: false, status: 500, text: "PRIVATE", error: "PRIVATE" }
          if (mode === "healthy") {
            return rpcOk({ enabled: true, automatic: false, debug: false, timeoutMs: 8000, contextTurns: 3, version: "one", warnings: [] })
          }
          return rpcOk({
            enabled: false,
            automatic: true,
            debug: false,
            timeoutMs: 8000,
            contextTurns: 3,
            version: "one",
            warnings: [],
            reason: "models_required",
          })
        }
        return { ok: false, status: 0, text: "" }
      },
    },
  })
  const session = setupHealthySession(h.host)
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await waitUntil(() => h.host.calls.toasts.length === 1, "first error toast")
    const first = h.host.calls.toasts[0]
    assert.equal(first.variant, "error")
    assert.equal(first.persistent, true)
    assert.equal(first.actions?.[0]?.label, "Open Predictions Setup")
    first.actions![0].run()
    assert.deepEqual(h.openedSettings, ["predictions"])

    mode = "private_error"
    await h.commands.get("status")!.run()
    assert.ok(h.dismissedToasts.includes(0), "previous error toast must be dismissed")
    const second = h.host.calls.toasts.at(-1)!
    assert.equal(second.variant, "error")
    assert.equal(second.persistent, false)
    assert.equal(second.actions?.[0]?.label, "Open prediction status")
    assert.doesNotMatch(second.description ?? "", /PRIVATE/)

    const openCountBefore = h.openedDialogs.length
    second.actions![0].run()
    await waitUntil(() => h.openedDialogs.length > openCountBefore, "status dialog opened from toast action")

    mode = "healthy"
    await h.commands.get("status")!.run()
    assert.ok(h.dismissedToasts.length >= 2, "clearing notice must dismiss error toast")
  } finally {
    plugin.dispose()
  }
})

test("status dialog shows the summary, toggles technical details and offers Predictions Setup", async () => {
  const h = createHarness()
  const session = setupHealthySession(h.host)
  h.host.respond.rpc("status", rpcOk({
    enabled: true,
    models: "local/a",
    automatic: false,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
    candidates: [],
  }))
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await h.commands.get("status")!.run()
    assert.equal(h.openedDialogs.length, 1)
    assert.equal(h.openedDialogs[0].id, "prediction-status")

    const dialog = h.dialogs.get("prediction-status")!
    const data = h.openedDialogs[0].data

    const tree1 = dialog.render(data)
    const nodes1: FakeUiNode[] = []
    walkNodes(tree1, n => nodes1.push(n))
    assert.equal(nodes1.some(n => n.kind === "field"), false, "status dialog must be read-only")

    const summaryText = collectText(tree1).join("\n")
    assert.match(summaryText, /Prediction status snapshot/)
    assert.match(summaryText, /State: Ready/)
    assert.match(summaryText, /Mode: Manual only/)

    const toggleToDetails = nodes1.find(n => n.kind === "button" && n.props?.text === "Technical details")
    assert.ok(toggleToDetails, "Technical details button must exist")
    toggleToDetails.props.onPress()

    const tree2 = dialog.render(data)
    const nodes2: FakeUiNode[] = []
    walkNodes(tree2, n => nodes2.push(n))
    const detailsText = collectText(tree2).join("\n")
    assert.match(detailsText, /Service plugin:/)
    assert.match(detailsText, /host: Desktop/)
    assert.match(detailsText, /hostVersion: 2\.6\.0/)

    const toggleToSummary = nodes2.find(n => n.kind === "button" && n.props?.text === "Status summary")
    assert.ok(toggleToSummary, "Status summary button must exist after toggle")
    toggleToSummary.props.onPress()

    const tree3 = dialog.render(data)
    assert.match(collectText(tree3).join("\n"), /Prediction status snapshot/)

    const setupBtn = nodes2.find(n => n.kind === "button" && n.props?.text === "Predictions Setup")
    assert.ok(setupBtn)
    setupBtn.props.onPress()
    assert.equal(h.closedDialogs, 1)
    assert.deepEqual(h.openedSettings, ["predictions"])

    const closeBtn = nodes2.find(n => n.kind === "button" && n.props?.text === "Close")
    assert.ok(closeBtn)
    closeBtn.props.onPress()
    assert.equal(h.closedDialogs, 2)
  } finally {
    plugin.dispose()
  }
})

test("status dialog shows the full text of the showing prediction", async () => {
  const longPrediction = Array.from(
    { length: 10 },
    (_, i) => `Line ${i + 1}: keep every character of this prediction intact.`,
  ).join("\n")
  assert.ok(longPrediction.length > 400)

  const h = createHarness()
  const session = setupHealthySession(h.host)
  h.host.respond.rpc("status", rpcOk({
    enabled: true,
    automatic: true,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
  }))
  h.host.respond.rpc("predict", rpcOk({ text: longPrediction }))
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await waitUntil(
      () => h.host.calls.ghost.some(([text, kind]) => text === longPrediction && kind === "suggestion"),
      "long suggestion painted",
    )

    await h.commands.get("status")!.run()
    assert.equal(h.openedDialogs.length, 1)
    const dialog = h.dialogs.get("prediction-status")!
    const tree = dialog.render(h.openedDialogs[0].data)
    const text = collectText(tree).join("\n")
    assert.ok(text.includes(longPrediction), "status dialog must render the entire 400+ char multiline prediction")
  } finally {
    plugin.dispose()
  }
})

test("setup command opens Settings at predictions", () => {
  const h = createHarness()
  const plugin = h.mount()
  try {
    h.commands.get("setup")!.run()
    assert.deepEqual(h.openedSettings, ["predictions"])
  } finally {
    plugin.dispose()
  }
})

test("memory keeps suppressed completions across a remount", async () => {
  let predictCalls = 0
  const h = createHarness({
    server: {
      async rpc(rpcID, method, input, options) {
        h.host.calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
        if (method === "status") {
          return rpcOk({ enabled: true, automatic: true, debug: false, timeoutMs: 8000, contextTurns: 3, version: "one", warnings: [] })
        }
        if (method === "predict") {
          predictCalls += 1
          return rpcOk({ text: "Old prediction" })
        }
        return { ok: false, status: 0, text: "" }
      },
    },
  })
  const session = setupHealthySession(h.host)
  h.host.emit.routed(session)

  let plugin = h.mount()
  try {
    await waitUntil(() => predictCalls === 1, "first automatic prediction")
    await waitUntil(() => h.host.calls.ghost.some(([text]) => text === "Old prediction"), "old prediction painted")

    h.host.emit.event({ type: "config.updated", serverId: "local" })
    await waitMs(150)
    assert.equal(predictCalls, 1)

    plugin.dispose()
    plugin = h.mount()
    await waitMs(150)
    assert.equal(predictCalls, 1, "remount must suppress the already-completed chat")

    h.host.emit.text("my existing draft")
    h.host.emit.event({ type: "plugin.updated", serverId: "local" })
    assert.equal(h.host.composer.text(), "my existing draft")
  } finally {
    plugin.dispose()
  }
})

test("diagnostics report host Desktop, host version, plugin version and feedback revision", async () => {
  const h = createHarness({
    app: { version: "2.6.1-custom", announce: () => {} },
  })
  const session = setupHealthySession(h.host)
  h.host.respond.rpc("status", rpcOk({
    enabled: true,
    automatic: false,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
  }))
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await h.commands.get("status")!.run()
    assert.equal(h.openedDialogs.length, 1)
    const details = String(h.openedDialogs[0].data.details ?? "")
    assert.match(details, /^host: Desktop$/m)
    assert.match(details, /^hostVersion: 2\.6\.1-custom$/m)
    assert.match(details, new RegExp(`^clientVersion: ${pluginVersion.replace(/\./g, "\\.")}$`, "m"))
    assert.match(details, new RegExp(`^feedbackRevision: ${feedbackRevision}$`, "m"))
    assert.match(details, /^composerEligible: true$/m)
  } finally {
    plugin.dispose()
  }
})

test("hint shows only after a completed reply and only while request-shortcut is bound", async () => {
  let boundKey: string | undefined = "⌥⇧P"
  const h = createHarness({
    keybind: id => (id === "opencode-predictions.request-shortcut" ? boundKey : undefined),
  })
  const session = setupHealthySession(h.host, {
    messages: [{ id: "m1", type: "user", text: "Hello", time: { created: 10 } }],
  })
  h.host.respond.rpc("status", rpcOk({
    enabled: true,
    automatic: false,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
  }))
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await waitUntil(() => h.host.calls.rpc.some(c => c.method === "status"), "status loaded")
    await waitMs(150)
    assert.equal(h.host.calls.ghost.some(([, kind]) => kind === "hint"), false)

    h.host.respond.request(
      new RegExp(`^/api/session/${session.id}/message(\\?|$)`),
      okJson({
        data: [
          { id: "m2", type: "assistant", content: [{ type: "text", text: "Reply." }], time: { created: 20, completed: 25 } },
          { id: "m1", type: "user", text: "Hello", time: { created: 10 } },
        ],
        cursor: {},
      }),
    )
    h.host.emit.session(makeSession({ messagesVersion: 2 }))

    await waitUntil(
      () => h.host.calls.ghost.some(([text, kind]) => kind === "hint" && text === "Option + Shift + P for a Prediction."),
      "hint ghost shown",
    )
    assert.equal(h.host.calls.rpc.filter(c => c.method === "predict").length, 0)

    boundKey = undefined
    await waitUntil(
      () => {
        const last = h.host.calls.ghost.at(-1)
        return last?.[0] === undefined && last?.[1] === "hint"
      },
      "hint cleared when unbound",
    )

    boundKey = "⌃P"
    await waitUntil(
      () => h.host.calls.ghost.some(([text, kind]) => kind === "hint" && text === "Control + P for a Prediction."),
      "hint updated when rebound",
    )
  } finally {
    plugin.dispose()
  }
})

test("progress events update communication status for the active request", async () => {
  const pendingPredict = deferred<HostResponse>()
  const h = createHarness({
    server: {
      async rpc(rpcID, method, input, options) {
        h.host.calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
        if (method === "status") {
          return rpcOk({ enabled: true, automatic: true, debug: false, timeoutMs: 8000, contextTurns: 3, version: "one", warnings: [] })
        }
        if (method === "predict") return await pendingPredict.promise
        return { ok: false, status: 0, text: "" }
      },
    },
  })
  const session = setupHealthySession(h.host)
  h.host.emit.routed(session)

  const plugin = h.mount()
  try {
    await waitUntil(() => h.host.calls.rpc.some(c => c.method === "predict"), "predict started")
    const req = h.host.calls.rpc.find(c => c.method === "predict")!.input as { requestID: string; sessionID: string }

    // Mismatched requestID is ignored.
    h.host.emit.event({
      type: "rpc.fcoouto.predictions.progress",
      serverId: "local",
      data: { requestID: "wrong-id", sessionID: req.sessionID, message: "ignore", modelName: "Wrong Model" },
    })
    assert.equal(h.host.calls.ghost.some(([text]) => typeof text === "string" && text.includes("Wrong Model")), false)

    h.host.emit.event({
      type: "rpc.fcoouto.predictions.progress",
      serverId: "local",
      data: { requestID: req.requestID, sessionID: req.sessionID, message: "trying", modelName: "Fast Model" },
    })
    assert.ok(h.host.calls.ghost.some(([text, kind]) => kind === "hint" && typeof text === "string" && text.includes("Fast Model")))

    pendingPredict.resolve(rpcOk({ text: "Final suggestion" }))
    await waitUntil(
      () => h.host.calls.ghost.some(([text, kind]) => kind === "suggestion" && text === "Final suggestion"),
      "final suggestion",
    )
  } finally {
    plugin.dispose()
  }
})

test("dispose clears ghost, toasts and listeners", async () => {
  const h = createHarness()
  const session = setupHealthySession(h.host)
  h.host.respond.rpc("status", rpcOk({
    enabled: false,
    automatic: true,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
    reason: "models_required",
  }))
  h.host.emit.routed(session)

  const plugin = h.mount()
  await waitUntil(() => h.host.calls.toasts.length === 1, "error toast shown")

  // Also ensure a showing ghost is cleared on dispose using a second healthy mount.
  plugin.dispose()
  assert.ok(h.dismissedToasts.includes(0), "error toast must be dismissed on dispose")

  const h2 = createHarness()
  const session2 = setupHealthySession(h2.host)
  h2.host.respond.rpc("status", rpcOk({
    enabled: true,
    automatic: true,
    debug: false,
    timeoutMs: 8000,
    contextTurns: 3,
    version: "one",
    warnings: [],
  }))
  h2.host.respond.rpc("predict", rpcOk({ text: "Active suggestion" }))
  h2.host.emit.routed(session2)

  const plugin2 = h2.mount()
  await waitUntil(
    () => h2.host.calls.ghost.some(([text, kind]) => text === "Active suggestion" && kind === "suggestion"),
    "suggestion shown before dispose",
  )

  plugin2.dispose()
  assert.deepEqual(h2.host.calls.ghost.at(-1), [undefined, "suggestion"])

  const ghostCount = h2.host.calls.ghost.length
  const rpcCount = h2.host.calls.rpc.length
  const requestCount = h2.host.calls.request.length
  const toastCount = h2.host.calls.toasts.length
  const announcedCount = h2.host.calls.announced.length

  h2.host.emit.text("draft after dispose")
  h2.host.emit.focus(false)
  h2.host.emit.session(makeSession({ version: 9 }))
  h2.host.emit.routed(makeSession({ id: "sess-after" }))
  h2.host.emit.event({ type: "config.updated", serverId: "local" })
  await waitMs(150)

  assert.equal(h2.host.calls.ghost.length, ghostCount)
  assert.equal(h2.host.calls.rpc.length, rpcCount)
  assert.equal(h2.host.calls.request.length, requestCount)
  assert.equal(h2.host.calls.toasts.length, toastCount)
  assert.equal(h2.host.calls.announced.length, announcedCount)
})
