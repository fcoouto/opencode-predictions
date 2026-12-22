import { test } from "node:test"
import assert from "node:assert/strict"
import { TextareaRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { createTerminalAdapter } from "../src/adapters/terminal.ts"
import tui from "../src/tui.ts"

test("terminal config events and plugin remount suppress old completion without touching composer", async () => {
  await using screen = await createTestRenderer({ width: 60, height: 8 })
  const editor = new TextareaRenderable(screen.renderer, { width: 60, height: 4 })
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "opencode", role: "prompt" })
  screen.renderer.root.add(editor); editor.focus()
  const session = { id: "ses_test", time: { idle: 2 }, location: { directory: "/project" } }
  const listeners = new Map<string, () => void>()
  const memory = { mounted: false, suppressed: [] as string[] }
  let calls = 0, version = "one"
  const ctx = {
    renderer: screen.renderer, location: session.location, app: { version: "test" },
    storage: { memory: () => [memory, (mutation: (draft: typeof memory) => void) => mutation(memory)] },
    data: { on: (name: string, run: () => void) => { listeners.set(name, run); return () => listeners.delete(name) }, session: { get: () => session, status: () => "idle", pending: { list: () => [] }, permission: { list: () => [] }, form: { list: () => [] } } },
    client: { rpc: () => ({ status: async () => ({ enabled: true, automatic: true, debug: false, timeoutMs: 8000, contextTurns: 3, version, warnings: [] }), predict: async () => { calls++; return { text: "Old prediction" } }, events: { on: () => () => {} } }) },
    keymap: { layer() {} }, ui: { router: { current: () => ({ type: "session", sessionID: session.id }) }, toast: { show() {} } },
  } as any
  let stop = tui.setup!(ctx) as () => void
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 1)
    version = "two"
    listeners.get("config.updated")!()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 1)
    assert.equal(editor.plainText, "")
    stop()
    stop = tui.setup!(ctx) as () => void
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 1)
    editor.setText("my existing draft")
    listeners.get("plugin.updated")!()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(editor.plainText, "my existing draft")
    assert.equal(calls, 1)
  } finally { stop() }
})

test("native terminal ghost is visible but absent from the draft and inserts without submission", async () => {
  await using screen = await createTestRenderer({ width: 60, height: 8 })
  let submissions = 0
  const editor = new TextareaRenderable(screen.renderer, { width: 60, height: 4, placeholder: "Original placeholder", onSubmit: () => { submissions++ } })
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "opencode", role: "prompt" })
  screen.renderer.root.add(editor)
  editor.focus()
  const adapter = createTerminalAdapter(screen.renderer)
  assert.equal(adapter.eligible(), true)
  assert.equal(adapter.paint("Run tests.\nExplain failures. 😀"), true)
  await screen.renderOnce()
  assert.ok(screen.captureCharFrame().includes("Run tests."))
  assert.equal(editor.plainText, "")
  assert.equal(adapter.insert("Run tests.\nExplain failures. 😀"), true)
  assert.equal(editor.plainText, "Run tests.\nExplain failures. 😀")
  assert.equal(submissions, 0)
  adapter.dispose()
  assert.equal(editor.placeholder, "Original placeholder")
})

test("shell/menu traits, a different editor, and typed input prevent native ghost acceptance", async () => {
  await using screen = await createTestRenderer({ width: 40, height: 6 })
  const editor = new TextareaRenderable(screen.renderer, { width: 40, height: 2 })
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "opencode", role: "prompt" })
  screen.renderer.root.add(editor)
  editor.focus()
  const adapter = createTerminalAdapter(screen.renderer)
  editor.insertText("my input")
  assert.equal(adapter.paint("must not appear"), false)
  assert.equal(adapter.insert("overwrite"), false)
  assert.equal(editor.plainText, "my input")
  editor.setText("")
  editor.traits = Object.assign({ status: "SHELL" }, { owner: "opencode", role: "prompt" })
  assert.equal(adapter.eligible(), false)
  editor.traits = Object.assign({ capture: ["tab", "escape"] as const }, { owner: "opencode", role: "prompt" })
  assert.equal(adapter.eligible(), false)
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "other", role: "search" })
  assert.equal(adapter.eligible(), false)
  assert.equal(createTerminalAdapter({ currentFocusedEditor: {} }).eligible(), false)
  adapter.dispose()
})

test("terminal activity frames retain the prefix and stop changing when withdrawn", async t => {
  let now = 0
  t.mock.method(Date, "now", () => now)
  await using screen = await createTestRenderer({ width: 30, height: 8 })
  const editor = new TextareaRenderable(screen.renderer, { width: 30, height: 6, placeholder: "Original placeholder" })
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "opencode", role: "prompt" })
  screen.renderer.root.add(editor); editor.focus()
  const adapter = createTerminalAdapter(screen.renderer)
  const value = { message: "", activity: { kind: "alternative" as const, name: "長い Model Display Name" } }
  for (const [time, frame] of [[0, "▰▱▱"], [200, "▱▰▱"], [400, "▱▱▰"]] as const) {
    now = time
    adapter.communicate(value)
    assert.equal(editor.placeholder, "\uFFFB" + frame + " 長い Model Display Name")
    await screen.renderOnce()
    assert.match(screen.captureCharFrame(), /Model Display Name/)
    assert.equal(editor.plainText, "")
  }
  adapter.communicate(undefined)
  assert.equal(editor.placeholder, "Original placeholder")
  now = 1000
  adapter.dispose()
  assert.equal(editor.placeholder, "Original placeholder")
})

test("terminal shortcut requests historical state without enabling automatic generation or submitting", async () => {
  await using screen = await createTestRenderer({ width: 60, height: 8 })
  let submissions = 0
  const editor = new TextareaRenderable(screen.renderer, { width: 60, height: 4, onSubmit: () => { submissions++ } })
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "opencode", role: "prompt" })
  screen.renderer.root.add(editor); editor.focus()
  const revision = Date.now() - 86400000
  const session = { id: "ses_old", time: { updated: revision }, location: { directory: "/project" } }
  const requests: any[] = []
  const commands = new Map<string, any>()
  const stop = tui.setup!({
    renderer: screen.renderer, location: session.location, app: { version: "test" },
    data: { on: () => () => {}, session: { get: () => session, status: () => "idle", pending: { list: () => [] }, permission: { list: () => [] }, form: { list: () => [] } } },
    client: { rpc: () => ({ status: async () => ({ enabled: true, automatic: true, debug: false, timeoutMs: 8000, contextTurns: 3, version: "one", warnings: [] }), predict: async (input: unknown) => { requests.push(input); return { text: "Continue the old conversation." } }, events: { on: () => () => {} } }) },
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_old" }) }, toast: { show() {} } },
    keymap: { layer: (factory: () => any) => { for (const command of factory().commands) commands.set(command.id, command) } },
  } as any)
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 0)
    assert.notEqual(commands.get("predictions.request-shortcut").run(), false)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests.length, 1)
    assert.equal(requests[0].manual, true)
    assert.equal(requests[0].completion, revision)
    await screen.renderOnce()
    assert.ok(screen.captureCharFrame().includes("Continue the old conversation."))
    assert.equal(editor.plainText, "")
    assert.equal(commands.get("predictions.accept").run(), undefined)
    assert.equal(editor.plainText, "Continue the old conversation.")
    assert.equal(submissions, 0)
  } finally { if (typeof stop === "function") stop() }
})

for (const [key, id, bind] of [
  ["Tab", "predictions.accept", "tab"],
  ["Right Arrow", "predictions.accept-right", "right"],
]) test(`terminal ${key} inserts a suggestion but passes through during generation and editing`, async t => {
  const previous = process.env.OPENCODE_CLI_CONFIG_CONTENT
  process.env.OPENCODE_CLI_CONFIG_CONTENT = '{"animations":false}'
  t.after(() => { if (previous === undefined) delete process.env.OPENCODE_CLI_CONFIG_CONTENT; else process.env.OPENCODE_CLI_CONFIG_CONTENT = previous })
  await using screen = await createTestRenderer({ width: 80, height: 12 })
  let submissions = 0
  const editor = new TextareaRenderable(screen.renderer, { width: 80, height: 8, onSubmit: () => { submissions++ } })
  editor.traits = Object.assign({ capture: ["tab"] as const }, { owner: "opencode", role: "prompt" })
  screen.renderer.root.add(editor); editor.focus()
  const session = { id: "ses_test", time: { idle: 2 }, location: { directory: "/project" } }
  const requests: any[] = []
  let finish!: (reply: any) => void
  const commands = new Map<string, any>()
  const stop = tui.setup!({
    renderer: screen.renderer, location: session.location, app: { version: "test" },
    data: { on: () => () => {}, session: { get: () => session, status: () => "idle", pending: { list: () => [] }, permission: { list: () => [] }, form: { list: () => [] } } },
    client: { rpc: () => ({ status: async () => ({ enabled: true, automatic: true, escalation: "manual", debug: false, timeoutMs: 8000, contextTurns: 3, version: "one", warnings: [] }), predict: async (input: any) => { requests.push(input); return input.escalation ? new Promise(resolve => { finish = resolve }) : { text: "Original prediction. 😀", escalation: { token: "next", group: 2, model: { providerID: "paid", id: "next" }, name: "Next model" } } }, events: { on: () => () => {} } }) },
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_test" }) }, toast: { show() { throw Error("unexpected abstention toast") } } },
    keymap: { layer: (factory: () => any) => { for (const command of factory().commands) commands.set(command.id, command) } },
  } as any)
  try {
    await new Promise(resolve => setImmediate(resolve)); await screen.renderOnce()
    const frame = screen.captureCharFrame()
    assert.match(frame, /Original prediction/)
    assert.doesNotMatch(frame, /Ask another|Alt\+Shift|quota|Next model/)
    assert.equal(editor.plainText, "")
    assert.equal(requests.length, 1)
    const accept = commands.get(id)
    assert.ok(accept)
    assert.equal(accept.bind, bind)
    commands.get("predictions.request-shortcut").run()
    await screen.renderOnce()
    assert.equal(editor.placeholder, "\uFFFB… Next model")
    assert.match(screen.captureCharFrame(), /… Next model/)
    assert.doesNotMatch(screen.captureCharFrame(), /Original prediction|Asking|quota/)
    assert.equal(accept.run(), false)
    assert.equal(editor.plainText, "")
    commands.get("predictions.request-shortcut").run()
    assert.equal(requests.length, 2)
    finish({ text: "Run the tests." })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests[1].escalation, "next")
    assert.equal(requests[1].manual, true)
    assert.equal(accept.run(), undefined)
    assert.equal(editor.plainText, "Run the tests.")
    assert.equal(accept.run(), false)
    assert.equal(editor.plainText, "Run the tests.")
    assert.equal(submissions, 0)
  } finally { if (typeof stop === "function") stop() }
})
