import { test } from "node:test"
import assert from "node:assert/strict"
import { createDesktopAdapter } from "../src/adapters/desktop.ts"
import { communicationText, type Communication } from "../src/controller.ts"
import { createFakeHost } from "./desktop-fake-host.ts"

test("eligible needs an active focused composer, no IME, no picker, no dialog and quotable", () => {
  const flags = {
    active: true,
    composing: false,
    pickerOpen: false,
    quotable: true,
    anyOpen: false,
  }
  const host = createFakeHost({
    composer: {
      active: () => flags.active,
      composing: () => flags.composing,
      pickerOpen: () => flags.pickerOpen,
      quotable: () => flags.quotable,
    },
    dialogs: {
      anyOpen: () => flags.anyOpen,
    },
  })
  const adapter = createDesktopAdapter(host)

  assert.equal(adapter.eligible(), true)

  const blockers: Array<[string, () => void, () => void]> = [
    ["inactive composer", () => { flags.active = false }, () => { flags.active = true }],
    ["blurred composer", () => { host.emit.focus(false) }, () => { host.emit.focus(true) }],
    ["IME composition", () => { flags.composing = true }, () => { flags.composing = false }],
    ["open picker", () => { flags.pickerOpen = true }, () => { flags.pickerOpen = false }],
    ["open dialog", () => { flags.anyOpen = true }, () => { flags.anyOpen = false }],
    ["unquotable composer", () => { flags.quotable = false }, () => { flags.quotable = true }],
    ["non-empty draft", () => { host.emit.text("my input") }, () => { host.emit.text("") }],
  ]

  for (const [label, block, restore] of blockers) {
    block()
    assert.equal(adapter.eligible(), false, `${label} must make eligible() false`)
    assert.equal(adapter.paint("Blocked suggestion"), false, `${label} must reject paint()`)
    assert.equal(adapter.insert("Blocked suggestion"), false, `${label} must reject insert()`)
    restore()
    assert.equal(adapter.eligible(), true, `restoring ${label} must restore eligible()`)
  }

  assert.deepEqual(host.calls.inserted, [])
  assert.deepEqual(host.calls.ghost, [])
  adapter.dispose()
})

test("paint shows a suggestion ghost and announces Prediction ready.", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  assert.equal(adapter.paint("Run the tests."), true)
  assert.equal(adapter.canAccept(), true)
  assert.equal(adapter.read(), "")
  assert.deepEqual(host.calls.ghost, [["Run the tests.", "suggestion"]])
  assert.deepEqual(host.calls.announced, ["Prediction ready."])

  // Repeated paint for the same suggestion must not re-announce or spam ghost calls.
  assert.equal(adapter.paint("Run the tests."), true)
  assert.deepEqual(host.calls.ghost, [["Run the tests.", "suggestion"]])
  assert.deepEqual(host.calls.announced, ["Prediction ready."])

  adapter.dispose()
})

test("long multiline prediction inserts exactly", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)
  const text = Array.from(
    { length: 10 },
    (_, i) => `Line ${i + 1}: preserve every character of this prediction 😀`,
  ).join("\n")
  assert.ok(text.length > 400, `expected >400 chars, got ${text.length}`)

  assert.equal(adapter.paint(text), true)
  assert.deepEqual(host.calls.ghost, [[text, "suggestion"]])
  assert.equal(adapter.read(), "")
  assert.equal(adapter.canAccept(), true)

  assert.equal(adapter.insert(text), true)
  assert.deepEqual(host.calls.inserted, [text])
  assert.equal(adapter.read(), text)
  assert.deepEqual(host.calls.request, [])
  assert.deepEqual(host.calls.rpc, [])

  adapter.dispose()
})

test("tab passes through for hint and status ghosts", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  adapter.hint("⌥⇧P")
  assert.equal(adapter.canAccept(), false)
  assert.equal(adapter.paint(undefined), false)
  assert.equal(host.calls.ghost.at(-1)?.[1], "hint")

  adapter.communicate({ message: "", activity: { kind: "initial" } })
  assert.equal(adapter.canAccept(), false)
  assert.equal(adapter.paint(undefined), false)
  assert.equal(host.calls.ghost.at(-1)?.[1], "status")

  adapter.communicate({
    message: "No prediction.",
    offer: { token: "next", group: 1, model: { providerID: "local", id: "b" }, name: "Second Model" },
  })
  assert.equal(adapter.canAccept(), false)

  adapter.dispose()
})

test("stale suggestion is never inserted after edit or route change", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  assert.equal(adapter.paint("First suggestion"), true)
  assert.equal(adapter.canAccept(), true)

  host.emit.text("x")
  assert.equal(adapter.canAccept(), false)
  assert.equal(adapter.read(), "x")
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "suggestion"])
  assert.equal(adapter.insert("First suggestion"), false)

  host.emit.text("")
  assert.equal(adapter.canAccept(), false)

  assert.equal(adapter.paint("Second suggestion"), true)
  assert.equal(adapter.canAccept(), true)

  host.emit.routed({
    id: "other-session",
    serverId: "local",
    directory: "/other",
    status: "idle",
    version: 1,
    messagesVersion: 1,
  })
  assert.equal(adapter.canAccept(), false)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "suggestion"])

  // Even if text() changes out-of-band without onText firing, draft mismatch blocks acceptance.
  let outOfBandText = ""
  const outOfBandHost = createFakeHost({
    composer: {
      text: () => outOfBandText,
    },
  })
  const outOfBandAdapter = createDesktopAdapter(outOfBandHost)
  assert.equal(outOfBandAdapter.paint("Third suggestion"), true)
  assert.equal(outOfBandAdapter.canAccept(), true)
  outOfBandText = "edited"
  assert.equal(outOfBandAdapter.canAccept(), false)

  adapter.dispose()
  outOfBandAdapter.dispose()
})

test("insert works after paint(undefined)", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  assert.equal(adapter.paint("Accepted prediction"), true)
  assert.equal(adapter.canAccept(), true)

  assert.equal(adapter.paint(undefined), false)
  assert.equal(adapter.canAccept(), false)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "suggestion"])

  assert.equal(adapter.insert("Accepted prediction"), true)
  assert.deepEqual(host.calls.inserted, ["Accepted prediction"])
  assert.equal(adapter.read(), "Accepted prediction")

  adapter.dispose()
})

test("blur withdraws the ghost and canAccept is false", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  assert.equal(adapter.paint("Blur test"), true)
  assert.equal(adapter.canAccept(), true)

  host.emit.focus(false)
  assert.equal(adapter.canAccept(), false)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "suggestion"])
  assert.equal(adapter.paint("While blurred"), false)
  assert.equal(adapter.insert("Blur test"), false)

  host.emit.focus(true)
  adapter.hint("⌥⇧P")
  assert.deepEqual(host.calls.ghost.at(-1), ["Option + Shift + P for a Prediction.", "hint"])
  host.emit.focus(false)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "hint"])

  adapter.dispose()
})

test("status changes are announced", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  adapter.communicate({ message: "No alternatives available." })
  assert.deepEqual(host.calls.announced, ["No alternatives available."])

  adapter.communicate({ message: "No alternatives available." })
  assert.deepEqual(host.calls.announced, ["No alternatives available."])

  adapter.communicate({ message: "Prediction failed." })
  assert.deepEqual(host.calls.announced, ["No alternatives available.", "Prediction failed."])

  adapter.communicate({ message: "", activity: { kind: "alternative", name: "Next model" } })
  adapter.communicate({ message: "", activity: { kind: "alternative", name: "Next model" } })
  assert.deepEqual(host.calls.announced, [
    "No alternatives available.",
    "Prediction failed.",
    "Requesting prediction from Next model.",
  ])

  adapter.communicate(undefined)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "status"])

  adapter.dispose()
})

test("hint shows the effective shortcut as Option + Shift + P for a Prediction. and hides when unbound", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  adapter.hint("⌥⇧P")
  assert.deepEqual(host.calls.ghost, [["Option + Shift + P for a Prediction.", "hint"]])
  assert.deepEqual(host.calls.announced, ["Option + Shift + P for a Prediction."])

  // Repeated call for the same hint does not spam ghost or announce.
  adapter.hint("⌥⇧P")
  assert.equal(host.calls.ghost.length, 1)
  assert.equal(host.calls.announced.length, 1)

  adapter.hint("⌘⌃⌥⇧p")
  assert.deepEqual(host.calls.ghost.at(-1), ["Command + Control + Option + Shift + P for a Prediction.", "hint"])

  adapter.hint("⌃P")
  assert.deepEqual(host.calls.ghost.at(-1), ["Control + P for a Prediction.", "hint"])

  adapter.hint("⇥")
  assert.deepEqual(host.calls.ghost.at(-1), ["⇥ for a Prediction.", "hint"])

  adapter.hint(undefined)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "hint"])

  // Hint yields while a suggestion or status is showing.
  assert.equal(adapter.paint("Real suggestion"), true)
  const ghostCountBeforeHint = host.calls.ghost.length
  adapter.hint("⌥⇧P")
  assert.equal(host.calls.ghost.length, ghostCountBeforeHint)

  adapter.dispose()
})

test("activity shows the dot meter without the U+FFFB prefix and animates", () => {
  const host = createFakeHost({ system: { platform: "macos", reducedMotion: () => false } })
  const adapter = createDesktopAdapter(host)
  const frame = /^(\u26AB\uFE0E\u26AA\uFE0E\u26AA\uFE0E|\u26AA\uFE0E\u26AB\uFE0E\u26AA\uFE0E|\u26AA\uFE0E\u26AA\uFE0E\u26AB\uFE0E)/
  adapter.communicate({ message: "", activity: { kind: "initial" } })
  const [initial, kind] = host.calls.ghost.at(-1)!
  assert.equal(kind, "status")
  assert.match(initial!, new RegExp(frame.source + "$"))
  assert.equal(initial!.includes("\uFFFB"), false)
  adapter.communicate({ message: "", activity: { kind: "alternative", name: "Next model" } })
  assert.match(host.calls.ghost.at(-1)![0]!, new RegExp(frame.source + " Next model$"))
  adapter.dispose()
})

test("status communication uses the status kind and reduced-motion text", () => {
  const macHost = createFakeHost({ system: { platform: "macos", reducedMotion: () => true } })
  const macAdapter = createDesktopAdapter(macHost)

  const initial: Communication = { message: "", activity: { kind: "initial" } }
  macAdapter.communicate(initial)
  assert.deepEqual(macHost.calls.ghost.at(-1), ["…", "status"])

  const alternative: Communication = { message: "", activity: { kind: "alternative", name: "Next model" } }
  macAdapter.communicate(alternative)
  assert.deepEqual(macHost.calls.ghost.at(-1), ["… Next model", "status"])

  const abstention: Communication = {
    message: "[First Model] provided no prediction.",
    offer: { token: "next", group: 1, model: { providerID: "local", id: "b" }, name: "Second Model" },
  }
  macAdapter.communicate(abstention)
  assert.deepEqual(macHost.calls.ghost.at(-1), [communicationText(abstention, true, "Option+Shift+P"), "status"])
  assert.deepEqual(macHost.calls.ghost.at(-1), [
    "[First Model] provided no prediction.\nOption+Shift+P: try [Second Model].",
    "status",
  ])

  const linuxHost = createFakeHost({ system: { platform: "linux" } })
  const linuxAdapter = createDesktopAdapter(linuxHost)
  linuxAdapter.communicate(abstention)
  assert.deepEqual(linuxHost.calls.ghost.at(-1), [communicationText(abstention, true, "Alt+Shift+P"), "status"])
  assert.deepEqual(linuxHost.calls.ghost.at(-1), [
    "[First Model] provided no prediction.\nAlt+Shift+P: try [Second Model].",
    "status",
  ])

  // communicate(undefined) must not withdraw an active suggestion.
  assert.equal(macAdapter.paint("Keep me"), true)
  const ghostCount = macHost.calls.ghost.length
  macAdapter.communicate(undefined)
  assert.equal(macHost.calls.ghost.length, ghostCount)
  assert.equal(macAdapter.canAccept(), true)

  macAdapter.dispose()
  linuxAdapter.dispose()
})

test("dispose clears the ghost and disconnects listeners", () => {
  const host = createFakeHost()
  const adapter = createDesktopAdapter(host)

  assert.equal(adapter.paint("Before dispose"), true)
  assert.equal(adapter.canAccept(), true)

  adapter.dispose()
  assert.equal(adapter.canAccept(), false)
  assert.deepEqual(host.calls.ghost.at(-1), [undefined, "suggestion"])

  const ghostCalls = host.calls.ghost.length
  const announcedCalls = host.calls.announced.length

  host.emit.text("typed after dispose")
  host.emit.focus(false)
  host.emit.routed({
    id: "sess-after",
    serverId: "local",
    directory: "/w",
    status: "idle",
    version: 1,
    messagesVersion: 1,
  })

  assert.equal(host.calls.ghost.length, ghostCalls)
  assert.equal(host.calls.announced.length, announcedCalls)
  assert.equal(adapter.paint("after dispose"), false)
  assert.equal(adapter.insert("after dispose"), false)
})
