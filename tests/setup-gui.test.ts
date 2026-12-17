import { test } from "node:test"
import assert from "node:assert/strict"
import { registerSetupGUI, setupEntries, setupText, type SetupRegister } from "../src/setup-gui.ts"
import { startDesktopPlugin } from "../src/desktop-plugin.ts"
import type { HostResponse, HostSession } from "../src/adapters/desktop-host.ts"
import { settingKeys, type SaveInput, type SetupSnapshot } from "../src/setup.ts"
import { createFakeHost, type FakeHostOverrides } from "./desktop-fake-host.ts"

const waitMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await waitMs(10)
  }
  assert.fail(`Timed out waiting for: ${label}`)
}

// Save runs in the background now that its press handler returns nothing: wait until it leaves the saving state.
async function saveSettled(h: { render(): unknown }) {
  await waitUntil(() => !!findButton(h.render(), "Save changes"), "save settled")
}

function okJson(json: unknown): HostResponse {
  return { ok: true, status: 200, json, text: JSON.stringify(json) }
}

function rpcOk(output: unknown): HostResponse {
  return okJson({ output })
}

type FakeUiNode = { kind: string; props: any; children: unknown[] }

function walkNodes(node: unknown, visit: (n: FakeUiNode) => void) {
  if (!node || typeof node !== "object") return
  if (Array.isArray(node)) {
    for (const child of node) walkNodes(child, visit)
    return
  }
  const candidate = node as Partial<FakeUiNode>
  if (typeof candidate.kind === "string") {
    visit(candidate as FakeUiNode)
    for (const child of candidate.children ?? []) walkNodes(child, visit)
  }
}

function findNode(root: unknown, predicate: (n: FakeUiNode) => boolean): FakeUiNode | undefined {
  let match: FakeUiNode | undefined
  walkNodes(root, n => {
    if (!match && predicate(n)) match = n
  })
  return match
}

function findAll(root: unknown, predicate: (n: FakeUiNode) => boolean): FakeUiNode[] {
  const matches: FakeUiNode[] = []
  walkNodes(root, n => {
    if (predicate(n)) matches.push(n)
  })
  return matches
}

function collectTexts(root: unknown): string[] {
  const texts: string[] = []
  walkNodes(root, n => {
    if (n.kind === "text" && typeof n.props === "string") texts.push(n.props)
    if (n.kind === "settingsList" && typeof n.props?.title === "string") texts.push(n.props.title)
    if (n.kind === "settingsRow") {
      if (typeof n.props?.title === "string") texts.push(n.props.title)
      if (typeof n.props?.description === "string") texts.push(n.props.description)
    }
    if (n.kind === "button" && typeof n.props?.text === "string") texts.push(n.props.text)
  })
  return texts
}

function findRow(root: unknown, id: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "settingsRow" && n.props?.id === id)
}

function findButton(root: unknown, text: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "button" && n.props?.text === text)
}

function findSwitch(root: unknown, label: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "switch" && n.props?.label === label)
}

function findSelect(root: unknown, label: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "select" && n.props?.label === label)
}

function findField(root: unknown, label: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "field" && n.props?.label === label)
}

function makeMemoView() {
  const cache = new Map<string, { version: string; result: unknown }>()
  let builds = 0
  return {
    view: {
      Memo(key: string, version: string, build: () => unknown) {
        const hit = cache.get(key)
        if (hit && hit.version === version) return hit.result
        builds += 1
        const result = build()
        cache.set(key, { version, result })
        return result
      },
    },
    get builds() {
      return builds
    },
  }
}

type HarnessOptions = {
  fields?: Record<string, unknown>
  writable?: boolean
  reason?: string
  readOnlyReads?: number
  noTarget?: boolean
  remote?: boolean
  directory?: string
  saveKind?: "saved" | "saved_not_active" | "conflict" | "failed"
  servers?: { key: string; isLocal: boolean; current: boolean }[]
  confirmAnswer?: boolean | (() => boolean)
  overrides?: FakeHostOverrides
}

function createSetupHarness(options: HarnessOptions = {}) {
  const defaults = {
    enabled: true,
    automatic: true,
    debug: false,
    includeGithubPRContext: false,
    escalation: "manual" as const,
    timeoutMs: 30000,
    contextTurns: 3,
  }

  let currentServer = options.remote ? "remote-host" : "local"
  let currentDirectory = options.directory ?? "/project"
  let hasTarget = !options.noTarget
  let reads = 0
  let saves: { server: string; directory: string; input: SaveInput }[] = []
  let previews = 0
  let predicts = 0
  let statusOpens = 0
  const confirms: { title: string; body?: string; confirmLabel?: string; destructive?: boolean }[] = []

  const initialFields = options.fields ?? { automatic: false, models: [["local/family/a#low"], ["local/b"]] }
  const serverSnapshots = new Map<string, SetupSnapshot>()

  const makeSnapshot = (server: string): SetupSnapshot => {
    if (!serverSnapshots.has(server)) {
      const fields = structuredClone(initialFields)
      const overrides = structuredClone(fields)
      const origins = Object.fromEntries(
        settingKeys.map(k => [k, Object.hasOwn(overrides, k) ? "preferences" : "default"]),
      ) as SetupSnapshot["origins"]
      const models = Array.isArray(fields.models)
        ? (fields.models as string[][]).map(g => g.join(", "))
        : undefined
      serverSnapshots.set(server, {
        revision: "r1",
        source: "/server/predictions.json",
        scope: "global",
        writable: options.writable ?? true,
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        fields,
        overrides,
        origins,
        activeRevision: "r1",
        effective: {
          ...defaults,
          ...fields,
          ...(models ? { models } : {}),
        } as SetupSnapshot["effective"],
        catalog: [
          { providerID: "local", id: "family/a", name: "Family A", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
          { providerID: "local", id: "b", name: "Model B", enabled: true, variants: [] },
        ],
        issues: [],
        serviceVersion: "v1",
      })
    }
    return serverSnapshots.get(server)!
  }

  let confirmAnswer = options.confirmAnswer ?? true
  const openedDialogs: { id: string; data?: Record<string, unknown> }[] = []

  const host = createFakeHost({
    ...options.overrides,
    dialogs: {
      confirm: async spec => {
        confirms.push(spec)
        return typeof confirmAnswer === "function" ? confirmAnswer() : confirmAnswer
      },
      open: (id, data) => {
        openedDialogs.push({ id, data })
      },
      ...options.overrides?.dialogs,
    },
    server: {
      async rpc(rpcID, method, input, rpcOptions) {
        host.calls.rpc.push({ rpcID, method, input, ...(rpcOptions !== undefined ? { options: rpcOptions } : {}) })
        const server = rpcOptions?.server ?? "local"
        const directory = rpcOptions?.directory ?? "/project"
        if (method === "settingsV2") {
          reads += 1
          const snap = makeSnapshot(server)
          const temporarilyReadOnly = reads <= (options.readOnlyReads ?? 0)
          return rpcOk({
            ...structuredClone(snap),
            ...(temporarilyReadOnly
              ? { writable: false, reason: "Server preferences are temporarily read-only." }
              : snap.writable
                ? {}
                : { reason: options.reason ?? "This configuration source is not verified for setup writes." }),
          })
        }
        if (method === "saveSettings") {
          const saveInput = structuredClone(input) as SaveInput
          saves.push({ server, directory, input: saveInput })
          if (options.saveKind === "conflict") {
            return rpcOk({ kind: "conflict", message: "Configuration changed. Reload settings before trying again." })
          }
          if (options.saveKind === "failed") {
            return rpcOk({ kind: "failed", message: "Settings were not saved. Reopen settings and try again." })
          }
          const snap = makeSnapshot(server)
          const nextFields: Record<string, unknown> = { ...snap.fields, ...saveInput.fields }
          if (saveInput.removeModels) delete nextFields.models
          const nextOverrides: Record<string, unknown> = { ...snap.overrides, ...saveInput.fields }
          if (saveInput.removeModels) delete nextOverrides.models
          for (const key of saveInput.reset ?? []) {
            delete nextOverrides[key]
            delete nextFields[key]
          }
          snap.fields = nextFields
          snap.overrides = nextOverrides
          snap.origins = Object.fromEntries(
            settingKeys.map(k => [k, Object.hasOwn(nextOverrides, k) ? "preferences" : "default"]),
          ) as SetupSnapshot["origins"]
          snap.revision = `r${saves.length + 1}`
          snap.serviceVersion = `v${saves.length + 1}`
          snap.activeRevision = options.saveKind === "saved_not_active" ? "r-stale" : snap.revision
          const models = Array.isArray(nextFields.models)
            ? (nextFields.models as string[][]).map(g => g.join(", "))
            : undefined
          snap.effective = {
            ...defaults,
            ...nextFields,
            ...(models ? { models } : {}),
          } as SetupSnapshot["effective"]
          return rpcOk({
            kind: options.saveKind === "saved_not_active" ? "saved_not_active" : "saved",
            revision: snap.revision,
            serviceVersion: snap.serviceVersion,
            ...(options.saveKind === "saved_not_active" ? { message: "Saved on disk." } : {}),
          })
        }
        if (method === "previewSettings") {
          previews += 1
          return rpcOk({ groups: [], issues: [] })
        }
        if (method === "contextFileStatus") {
          return rpcOk({ set: false })
        }
        if (method === "predict") {
          predicts += 1
          return rpcOk({})
        }
        return { ok: false, status: 0, text: "", error: `Unmocked RPC: ${method}` }
      },
      ...options.overrides?.server,
    },
  })

  if (options.servers !== undefined) {
    host.emit.servers(options.servers)
  } else {
    host.emit.servers([
      { key: "local", isLocal: true, current: !options.remote },
      { key: "remote-host", isLocal: false, current: !!options.remote },
    ])
  }

  let registeredPage: Parameters<SetupRegister["page"]>[0] | undefined
  const registeredDialogs = new Map<string, Parameters<SetupRegister["dialog"]>[0]>()

  const getTarget = () => {
    if (!hasTarget || !currentDirectory) return undefined
    const listed = host.servers.list().find(s => s.key === currentServer)
    return {
      server: currentServer,
      directory: currentDirectory,
      local: listed ? listed.isLocal : currentServer === "local",
    }
  }

  const memo = makeMemoView()
  const stop = registerSetupGUI(
    host,
    {
      page(spec) {
        registeredPage = spec
      },
      dialog(spec) {
        registeredDialogs.set(spec.id, spec)
      },
    },
    getTarget,
    () => {
      statusOpens += 1
    },
  )

  const render = (targetProp?: string) => {
    assert.ok(registeredPage, "settings page must be registered")
    return registeredPage.render(memo.view, targetProp !== undefined ? { target: targetProp } : {})
  }

  const idle = async () => {
    await waitUntil(() => {
      const tree = render()
      return !findRow(tree, "predictions-loading") && !!findRow(tree, "predictions-save")
    }, "settings page idle")
  }

  return {
    host,
    memo,
    get page() {
      return registeredPage!
    },
    dialogs: registeredDialogs,
    openedDialogs,
    confirms,
    saves,
    get reads() {
      return reads
    },
    get previews() {
      return previews
    },
    get predicts() {
      return predicts
    },
    get statusOpens() {
      return statusOpens
    },
    render,
    idle,
    setConfirmAnswer(val: boolean | (() => boolean)) {
      confirmAnswer = val
    },
    switchTarget(server: string, directory = currentDirectory) {
      currentServer = server
      currentDirectory = directory
      hasTarget = true
      host.emit.routed({
        id: "ses_1",
        serverId: server,
        directory,
        status: "idle",
        version: 1,
        messagesVersion: 1,
      })
    },
    switchDirectory(directory: string) {
      currentDirectory = directory
      hasTarget = Boolean(directory)
      host.emit.routed(
        directory
          ? { id: "ses_1", serverId: currentServer, directory, status: "idle", version: 1, messagesVersion: 1 }
          : undefined,
      )
    },
    snapshot(server = currentServer) {
      return makeSnapshot(server)
    },
    dispose: stop,
  }
}

test("page orders Behavior, Models, Advanced with exact labels and Advanced collapsed", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    const tree = h.render()
    const lists = findAll(tree, n => n.kind === "settingsList" && typeof n.props?.title === "string")
    assert.deepEqual(lists.map(l => l.props.title), ["Behavior", "Models", "Group 1 — Tried first", "Group 2 — If Group 1 fails", "Advanced"])

    const behaviorRows = findAll(lists[0], n => n.kind === "settingsRow")
    assert.deepEqual(
      behaviorRows.map(r => [r.props.id, r.props.title]),
      [
        ["predictions-enabled", "Enable Predictions"],
        ["predictions-automatic", "Predict After Replies"],
        ["predictions-escalation", "Escalation Mode"],
      ],
    )

    // Models entry is in page search entries between Behavior and Advanced.
    const entryTitles = h.page.entries.map(e => e.title)
    assert.ok(entryTitles.indexOf("Escalation Mode") < entryTitles.indexOf("Models"))
    assert.ok(entryTitles.indexOf("Models") < entryTitles.indexOf("Timeout per model"))

    // Advanced is collapsed initially.
    assert.equal(findRow(tree, "predictions-advanced-github"), undefined)
    assert.equal(findSwitch(tree, "Include GitHub PR context"), undefined)

    const toggleAdvanced = findButton(findRow(tree, "predictions-advanced")!, "Show advanced settings")
    assert.ok(toggleAdvanced)
    toggleAdvanced.props.onPress()

    const expanded = h.render()
    const advancedRows = findAll(
      findAll(expanded, n => n.kind === "settingsList" && n.props?.title === "Advanced")[0],
      n => n.kind === "settingsRow",
    )
    assert.deepEqual(
      advancedRows.map(r => [r.props.id, r.props.title]),
      [
        ["predictions-advanced", "Advanced settings"],
        ["predictions-advanced-timeout", "Timeout per model"],
        ["predictions-advanced-context", "Recent interactions"],
        ["predictions-advanced-context-file", "Context file"],
        ["predictions-advanced-github", "Include GitHub PR context"],
        ["predictions-advanced-debug", "Debug notices"],
      ],
    )

    const timeoutField = findField(expanded, "Timeout per model")!
    assert.equal(timeoutField.props.editor.text(), "30000")
    assert.match(findRow(expanded, "predictions-advanced-timeout")!.props.description, /Default 30000/)

    const githubSwitch = findSwitch(expanded, "Include GitHub PR context")!
    assert.equal(githubSwitch.props.checked, false)
    const githubDesc = findRow(expanded, "predictions-advanced-github")!.props.description
    assert.match(githubDesc, /private/i)
    assert.match(githubDesc, /fallback and paid/i)

    assert.equal(h.predicts, 0)
  } finally {
    h.dispose()
  }
})

test("the Predictions Setup command and settings search entries open the same page", async () => {
  const host = createFakeHost()
  host.respond.request(/^\/api\/location$/, okJson({ directory: "/default" }))
  host.respond.rpc("settingsV2", rpcOk({
    revision: "r1",
    source: "/server/predictions.json",
    scope: "global",
    writable: true,
    fields: {},
    overrides: {},
    origins: Object.fromEntries(settingKeys.map(k => [k, "default"])),
    activeRevision: "r1",
    effective: { enabled: true, automatic: true, debug: false, includeGithubPRContext: false, escalation: "manual", timeoutMs: 30000, contextTurns: 3 },
    catalog: [],
    issues: [],
    serviceVersion: "v1",
  }))
  host.respond.rpc("contextFileStatus", rpcOk({ set: false }))

  const commands = new Map<string, any>()
  const dialogs = new Map<string, any>()
  const pages = new Map<string, any>()
  const openedSettings: string[] = []
  host.layout.openSettings = page => {
    openedSettings.push(page)
  }

  const plugin = startDesktopPlugin(host, {
    command: spec => commands.set(spec.id, spec),
    dialog: spec => dialogs.set(spec.id, spec),
    page: spec => pages.set(spec.id, spec),
  })

  try {
    const setupCmd = commands.get("setup")!
    assert.equal(setupCmd.title, "Predictions Setup")
    assert.equal(setupCmd.group, "Predictions")
    assert.equal(setupCmd.bind, undefined)
    setupCmd.run()
    assert.deepEqual(openedSettings, ["predictions"])

    const page = pages.get("predictions")
    assert.ok(page)
    assert.equal(page.title, "Predictions")
    assert.equal(page.icon, "comment")
    assert.ok(dialogs.has("predictions-pattern"))

    for (const title of [
      "Enable Predictions",
      "Predict After Replies",
      "Escalation Mode",
      "Models",
      "Timeout per model",
      "Recent interactions",
      "Include GitHub PR context",
      "Debug notices",
    ]) {
      assert.ok(setupEntries.some(entry => entry.title === title), title)
      assert.ok(page.entries.some((entry: any) => entry.title === title), title)
    }

    const memo = makeMemoView()
    await waitUntil(() => {
      const tree = page.render(memo.view, {})
      return !!findRow(tree, "predictions-save")
    }, "plugin setup page loaded")

    const revealed = page.render(memo.view, { target: "predictions-advanced-github" })
    assert.ok(findSwitch(revealed, "Include GitHub PR context"))
  } finally {
    plugin.dispose()
  }
})

test("Save sends only edited fields and reads back an active result", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    let tree = h.render()
    assert.equal(findButton(tree, "Save changes")!.props.disabled, true)

    findSwitch(tree, "Predict After Replies")!.props.onChange({ kind: "change", checked: true })
    tree = h.render()
    findButton(tree, "Show advanced settings")!.props.onPress()
    tree = h.render()
    findSwitch(tree, "Include GitHub PR context")!.props.onChange({ kind: "change", checked: true })
    tree = h.render()

    const saveBtn = findButton(tree, "Save changes")!
    assert.equal(saveBtn.props.disabled, false)
    saveBtn.props.onPress()
    await saveSettled(h)

    await waitUntil(() => h.saves.length === 1, "save completed")
    assert.deepEqual(h.saves[0].input.fields, { automatic: true, includeGithubPRContext: true })
    assert.equal(h.saves[0].server, "local")
    assert.equal(h.predicts, 0)
    assert.equal(h.confirms.length, 0)

    tree = h.render()
    assert.ok(collectTexts(tree).some(t => /Saved\. The new settings are active/.test(t)))
    assert.equal(findButton(tree, "Save changes")!.props.disabled, true)
  } finally {
    h.dispose()
  }
})

test("GitHub PR context round-trips on and off", async () => {
  const h = createSetupHarness({ fields: { models: [["local/b"]], includeGithubPRContext: true } })
  try {
    await h.idle()
    findButton(h.render(), "Show advanced settings")!.props.onPress()
    let tree = h.render()
    assert.equal(findSwitch(tree, "Include GitHub PR context")!.props.checked, true)

    findSwitch(tree, "Include GitHub PR context")!.props.onChange({ kind: "change", checked: false })
    findButton(h.render(), "Save changes")!.props.onPress()
    await saveSettled(h)
    await waitUntil(() => h.saves.length === 1, "save off")
    assert.deepEqual(h.saves[0].input.fields, { includeGithubPRContext: false })
    assert.equal(h.snapshot().fields.includeGithubPRContext, false)

    tree = h.render()
    assert.equal(findSwitch(tree, "Include GitHub PR context")!.props.checked, false)
    findSwitch(tree, "Include GitHub PR context")!.props.onChange({ kind: "change", checked: true })
    findButton(h.render(), "Save changes")!.props.onPress()
    await saveSettled(h)
    await waitUntil(() => h.saves.length === 2, "save on")
    assert.deepEqual(h.saves[1].input.fields, { includeGithubPRContext: true })
    assert.equal(h.snapshot().fields.includeGithubPRContext, true)
  } finally {
    h.dispose()
  }
})

test("timeout accepts only whole numbers and the draft blocks Save until valid", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    findButton(h.render(), "Show advanced settings")!.props.onPress()
    let tree = h.render()
    const field = findField(tree, "Timeout per model")!
    field.props.editor.set("8000oops")

    tree = h.render()
    assert.equal(findField(tree, "Timeout per model")!.props.invalid, true)
    assert.equal(findButton(tree, "Save changes")!.props.disabled, true)
    assert.ok(findNode(findRow(tree, "predictions-advanced-timeout"), n => n.kind === "text" && (n.children[0] as any)?.role === "alert"))

    field.props.editor.set("9000")
    tree = h.render()
    assert.equal(findField(tree, "Timeout per model")!.props.invalid, false)
    assert.equal(findButton(tree, "Save changes")!.props.disabled, false)
    assert.equal(findNode(findRow(tree, "predictions-advanced-timeout"), n => n.kind === "text" && (n.children[0] as any)?.role === "alert"), undefined)

    await findButton(tree, "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "timeout saved")
    assert.deepEqual(h.saves[0].input.fields, { timeoutMs: 9000 })
  } finally {
    h.dispose()
  }
})

test("the reason Save is disabled stays visible next to Save even when Advanced is collapsed", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    findButton(h.render(), "Show advanced settings")!.props.onPress()
    let tree = h.render()
    findField(tree, "Timeout per model")!.props.editor.set("8000oops")
    findButton(h.render(), "Hide advanced settings")!.props.onPress()

    tree = h.render()
    assert.equal(findButton(tree, "Save changes")!.props.disabled, true)
    const statusText = findNode(tree, n => n.kind === "text" && (n.children[0] as any)?.role === "status")
    assert.ok(statusText)
    assert.match(String(statusText.props), /whole number/i)
  } finally {
    h.dispose()
  }
})

test("Reset to defaults sits above Save and stages removal", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    let tree = h.render()
    const rows = findAll(tree, n => n.kind === "settingsRow")
    const resetIdx = rows.findIndex(r => r.props.id === "predictions-reset")
    const saveIdx = rows.findIndex(r => r.props.id === "predictions-save")
    assert.ok(resetIdx >= 0 && saveIdx > resetIdx, "Reset comes before Save")

    assert.match(rows[resetIdx].props.description, /Nothing changes until you save/)
    assert.match(rows[saveIdx].props.description, /Simultaneous saves can overwrite each other's changes, including different settings/)
    assert.match(rows[saveIdx].props.description, /recovery copy may not contain those changes/)
    assert.equal(setupText.warning, rows[saveIdx].props.description)

    await findButton(tree, "Reset to defaults")!.props.onPress()
    assert.equal(h.saves.length, 0)
    tree = h.render()
    assert.equal(findButton(tree, "Save changes")!.props.disabled, false)

    await findButton(tree, "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "reset saved")
    assert.deepEqual(h.saves[0].input.reset, ["models", "automatic"])
  } finally {
    h.dispose()
  }
})

test("conflict and failure keep the draft, and saved-not-active is explained", async () => {
  for (const [saveKind, pattern] of [
    ["conflict", /Configuration changed/],
    ["failed", /not saved/],
    ["saved_not_active", /activation is not verified/],
  ] as const) {
    const h = createSetupHarness({ saveKind })
    try {
      await h.idle()
      findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
      findButton(h.render(), "Save changes")!.props.onPress()
      await saveSettled(h)
      await waitUntil(() => h.saves.length === 1, `${saveKind} save finished`)
      const tree = h.render()
      const statusText = findNode(tree, n => n.kind === "text" && (n.children[0] as any)?.role === "status")
      assert.ok(statusText)
      assert.match(String(statusText.props), pattern)
      if (saveKind !== "saved_not_active") {
        assert.equal(findSwitch(tree, "Enable Predictions")!.props.checked, false, "draft preserved")
        assert.ok(findButton(tree, "Reload settings"))
      }
    } finally {
      h.dispose()
    }
  }
})

test("read-only configurations explain why, disable every control and never offer Save", async () => {
  const h = createSetupHarness({
    writable: false,
    reason: "This configuration source is not verified for setup writes.",
  })
  try {
    await h.idle()
    findButton(h.render(), "Show advanced settings")!.props.onPress()
    const tree = h.render()
    const roRow = findRow(tree, "predictions-readonly")
    assert.ok(roRow)
    assert.match(roRow.props.description, /not verified for setup writes/)

    assert.equal(findSwitch(tree, "Enable Predictions")!.props.disabled, true)
    assert.equal(findSwitch(tree, "Predict After Replies")!.props.disabled, true)
    assert.equal(findSelect(tree, "Escalation Mode")!.props.disabled, true)
    assert.equal(findField(tree, "Timeout per model")!.props.disabled, true)
    assert.equal(findSelect(tree, "Recent interactions")!.props.disabled, true)
    assert.equal(findSwitch(tree, "Include GitHub PR context")!.props.disabled, true)
    assert.equal(findSwitch(tree, "Debug notices")!.props.disabled, true)
    assert.equal(findButton(tree, "Reset to defaults")!.props.disabled, true)
    assert.equal(findButton(tree, "Save changes")!.props.disabled, true)
  } finally {
    h.dispose()
  }
})

test("a read-only first load retries once on its own", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createSetupHarness({ readOnlyReads: 1 })
  try {
    await flushMicrotasks()
    assert.ok(findRow(h.render(), "predictions-readonly"))
    assert.equal(h.reads, 1)

    t.mock.timers.tick(2500)
    await flushMicrotasks()
    const tree = h.render()
    assert.equal(findRow(tree, "predictions-readonly"), undefined)
    assert.equal(findSwitch(tree, "Enable Predictions")?.props.disabled, false)
    assert.equal(h.reads, 2)
  } finally {
    h.dispose()
  }

  const persistent = createSetupHarness({ writable: false })
  try {
    await flushMicrotasks()
    assert.ok(findRow(persistent.render(), "predictions-readonly"))
    assert.equal(persistent.reads, 1)

    t.mock.timers.tick(2500)
    await flushMicrotasks()
    assert.ok(findRow(persistent.render(), "predictions-readonly"))
    assert.equal(persistent.reads, 2)

    // Persistently read-only configs stop at exactly two reads.
    t.mock.timers.tick(2500)
    await flushMicrotasks()
    persistent.render()
    t.mock.timers.tick(2500)
    await flushMicrotasks()
    assert.equal(persistent.reads, 2)
  } finally {
    persistent.dispose()
  }
})

test("no routed session pins the local server", async () => {
  const host = createFakeHost()
  host.respond.request(/^\/api\/location$/, okJson({ directory: "/default-dir" }))
  host.respond.rpc("settingsV2", rpcOk({
    revision: "r1",
    source: "/server/predictions.json",
    scope: "global",
    writable: true,
    fields: {},
    overrides: {},
    origins: Object.fromEntries(settingKeys.map(k => [k, "default"])),
    activeRevision: "r1",
    effective: { enabled: true, automatic: true, debug: false, includeGithubPRContext: false, escalation: "manual", timeoutMs: 30000, contextTurns: 3 },
    catalog: [],
    issues: [],
    serviceVersion: "v1",
  }))
  host.respond.rpc("contextFileStatus", rpcOk({ set: false }))

  const pages = new Map<string, any>()
  const plugin = startDesktopPlugin(host, {
    command: () => {},
    dialog: () => {},
    page: spec => pages.set(spec.id, spec),
  })
  try {
    await waitUntil(() => host.calls.rpc.some(c => c.method === "settingsV2"), "settingsV2 called")
    const call = host.calls.rpc.find(c => c.method === "settingsV2")!
    assert.deepEqual(call.options, { server: "local", directory: "/default-dir" })

    const memo = makeMemoView()
    await waitUntil(() => {
      const tree = pages.get("predictions").render(memo.view, {})
      return !!findRow(tree, "predictions-save")
    }, "loaded with local server")
    const tree = pages.get("predictions").render(memo.view, {})
    assert.ok(collectTexts(tree).some(t => /User prediction preferences on this computer\./.test(t)))
  } finally {
    plugin.dispose()
  }
})

test("a changed server target requires discard confirmation", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: true })
    h.switchTarget("remote-host", "/remote-dir")

    let tree = h.render()
    const switchRow = findRow(tree, "predictions-switch")
    assert.ok(switchRow)
    assert.match(switchRow.props.title, /Switch to remote-host/)

    // Saving while dirty targets the original pinned server and then follows remote-host automatically.
    await findButton(tree, "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "saved to pinned server")
    assert.equal(h.saves[0].server, "local")
    await waitUntil(() => {
      const t = h.render()
      return !findRow(t, "predictions-switch") && collectTexts(t).some(s => /remote-host/.test(s)) && !!findRow(t, "predictions-save")
    }, "auto-followed clean server")

    // Dirty draft on remote-host requires confirmation to switch back.
    h.setConfirmAnswer(false)
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: true })
    h.switchTarget("local", "/project")

    tree = h.render()
    assert.ok(findRow(tree, "predictions-switch"))
    await findButton(findRow(tree, "predictions-switch")!, "Switch server")!.props.onPress()
    assert.equal(h.confirms.length, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true, "declining keeps draft")

    h.setConfirmAnswer(true)
    await findButton(findRow(h.render(), "predictions-switch")!, "Switch server")!.props.onPress()
    await waitUntil(() => {
      const t = h.render()
      return !findRow(t, "predictions-switch") && collectTexts(t).some(s => /this computer/.test(s))
    }, "confirmed switch to local")
  } finally {
    h.dispose()
  }
})

test("a location-only change on the same server re-pins a clean draft silently", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    const readsBefore = h.reads
    h.switchDirectory("/other-project")
    await waitUntil(() => h.reads > readsBefore, "clean draft re-pinned and reloaded")
    assert.equal(findRow(h.render(), "predictions-switch"), undefined)
    assert.equal(h.confirms.length, 0)
    assert.equal(
      h.host.calls.rpc.filter(c => c.method === "settingsV2").at(-1)?.options?.directory,
      "/other-project",
    )

    // Dirty draft stays on the old pin and re-pins silently after Discard.
    findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
    const readsBeforeDirty = h.reads
    h.switchDirectory("/third-project")
    await waitMs(50)
    assert.equal(h.reads, readsBeforeDirty)
    assert.equal(findRow(h.render(), "predictions-switch"), undefined)
    assert.equal(findSwitch(h.render(), "Enable Predictions")!.props.checked, false)

    findButton(h.render(), "Discard changes")!.props.onPress()
    await waitUntil(() => h.reads > readsBeforeDirty, "re-pinned after discard")
    assert.equal(
      h.host.calls.rpc.filter(c => c.method === "settingsV2").at(-1)?.options?.directory,
      "/third-project",
    )
    assert.equal(findSwitch(h.render(), "Enable Predictions")!.props.checked, true)

    // Dirty draft stays on the old pin, saves to that pin, and re-pins silently after Save.
    findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
    const readsBeforeSave = h.reads
    h.switchDirectory("/fourth-project")
    await waitMs(50)
    assert.equal(h.reads, readsBeforeSave)

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1 && h.reads > readsBeforeSave, "saved to old pin and re-pinned")
    assert.equal(h.saves[0].directory, "/third-project")
    assert.equal(
      h.host.calls.rpc.filter(c => c.method === "settingsV2").at(-1)?.options?.directory,
      "/fourth-project",
    )
  } finally {
    h.dispose()
  }
})

test("Reload settings asks before it discards an unsaved draft", async () => {
  const h = createSetupHarness({ saveKind: "conflict" })
  try {
    await h.idle()
    findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => !!findButton(h.render(), "Reload settings"), "Reload settings shown")

    h.setConfirmAnswer(false)
    await findButton(h.render(), "Reload settings")!.props.onPress()
    assert.equal(h.confirms.length, 1)
    assert.match(h.confirms[0].title, /Discard/)
    assert.equal(findSwitch(h.render(), "Enable Predictions")!.props.checked, false)

    h.setConfirmAnswer(true)
    await findButton(h.render(), "Reload settings")!.props.onPress()
    await waitUntil(() => !findButton(h.render(), "Reload settings"), "reloaded and cleared blocked state")
    assert.equal(findSwitch(h.render(), "Enable Predictions")!.props.checked, true)
  } finally {
    h.dispose()
  }
})

test("search target predictions-advanced opens Advanced once", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    let tree = h.render("predictions-advanced-github")
    assert.ok(findSwitch(tree, "Include GitHub PR context"), "search target opens Advanced")

    findButton(tree, "Hide advanced settings")!.props.onPress()
    for (let i = 0; i < 5; i++) {
      tree = h.render("predictions-advanced-github")
      assert.equal(findSwitch(tree, "Include GitHub PR context"), undefined, `render ${i + 1} keeps Advanced hidden`)
    }

    tree = h.render("predictions-advanced-timeout")
    assert.ok(findField(tree, "Timeout per model"), "new target opens Advanced again")
  } finally {
    h.dispose()
  }
})

test("rendering never loads or saves", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    const readsAfterInit = h.reads
    assert.equal(readsAfterInit, 1)
    assert.equal(h.saves.length, 0)

    for (let i = 0; i < 50; i++) h.render()
    await waitMs(50)
    assert.equal(h.reads, 1)
    assert.equal(h.saves.length, 0)
  } finally {
    h.dispose()
  }
})

test("renders are memoized by the editor version", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    const buildsBefore = h.memo.builds
    for (let i = 0; i < 10; i++) h.render()
    assert.equal(h.memo.builds, buildsBefore, "unchanged frames do not rebuild")

    findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
    h.render()
    assert.equal(h.memo.builds, buildsBefore + 1, "editor change bumps memo version once")

    for (let i = 0; i < 10; i++) h.render()
    assert.equal(h.memo.builds, buildsBefore + 1)
  } finally {
    h.dispose()
  }
})

test("empty server list while servers load retries when servers arrive", async () => {
  const h = createSetupHarness({ servers: [] })
  try {
    await waitUntil(
      () => !!findRow(h.render(), "predictions-unavailable") && !findRow(h.render(), "predictions-loading"),
      "not-connected state shown while server list is empty",
    )
    assert.equal(h.reads, 0, "setup API rejected before calling settingsV2")
    const emptyTree = h.render()
    assert.equal(findRow(emptyTree, "predictions-error"), undefined)
    assert.equal(collectTexts(emptyTree).some(t => /update the Predictions plugin/i.test(t)), false)

    h.host.emit.servers([{ key: "local", isLocal: true, current: true }])
    await h.idle()
    assert.equal(h.reads, 1)
    const tree = h.render()
    assert.equal(findRow(tree, "predictions-unavailable"), undefined)
    assert.equal(findRow(tree, "predictions-error"), undefined)
    assert.ok(collectTexts(tree).some(t => /User prediction preferences on this computer\./.test(t)))
  } finally {
    h.dispose()
  }
})

test("error row uses alert role and explains plugin mismatch when server is listed", async () => {
  const h = createSetupHarness({
    overrides: {
      server: {
        async rpc(rpcID, method, input, options) {
          h.host.calls.rpc.push({ rpcID, method, input, ...(options !== undefined ? { options } : {}) })
          if (method === "contextFileStatus") return rpcOk({ set: false })
          return { ok: false, status: 500, text: "boom", error: "boom" }
        },
      },
    },
  })
  try {
    await waitUntil(() => !!findRow(h.render(), "predictions-error"), "error row rendered")
    const row = findRow(h.render(), "predictions-error")!
    assert.equal(row.props.role, "alert")
    assert.match(row.props.description, /update the Predictions plugin on both this client and the server/i)
  } finally {
    h.dispose()
  }
})

test("switching server aborts if target changes while confirmation is open", async () => {
  let resolveConfirm!: (value: boolean) => void
  const h = createSetupHarness({
    overrides: {
      dialogs: {
        confirm: async spec => {
          h.confirms.push(spec)
          return await new Promise<boolean>(resolve => {
            resolveConfirm = resolve
          })
        },
      },
    },
  })
  try {
    await h.idle()
    findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
    h.switchTarget("remote-host", "/remote-dir")

    const switchBtn = findButton(findRow(h.render(), "predictions-switch")!, "Switch server")!
    switchBtn.props.onPress()
    assert.equal(h.confirms.length, 1)

    // Routed session switches back to local before the user answers the dialog.
    h.switchTarget("local", "/project")
    resolveConfirm(true)
    await flushMicrotasks(64)

    assert.equal(h.reads, 1, "must not dispose and re-open after target changed back")
    assert.equal(findSwitch(h.render(), "Enable Predictions")!.props.checked, false)
  } finally {
    h.dispose()
  }
})

test("a rejected confirmation shows a safe toast and no unhandled rejection", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on("unhandledRejection", onUnhandled)
  const h = createSetupHarness({
    overrides: {
      dialogs: {
        confirm: async () => {
          throw new Error("provider secret detail")
        },
      },
    },
  })
  try {
    await h.idle()
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: true })

    findButton(h.render(), "Reset to defaults")!.props.onPress()
    await waitUntil(() => h.host.calls.toasts.length === 1, "failure toast")
    await waitMs(10)

    const [toast] = h.host.calls.toasts
    assert.equal(toast.title, "Could not complete that action. Try again.")
    assert.equal(toast.variant, "error")
    assert.equal(toast.duration, 8)
    assert.equal(toast.persistent, false)
    assert.doesNotMatch(JSON.stringify(toast), /provider secret/)
    assert.deepEqual(unhandled, [])
  } finally {
    process.off("unhandledRejection", onUnhandled)
    h.dispose()
  }
})

function createPluginSetupHarness(options: { pendingSave?: boolean } = {}) {
  const defaults = {
    enabled: true,
    automatic: true,
    debug: false,
    includeGithubPRContext: false,
    escalation: "manual" as const,
    timeoutMs: 30000,
    contextTurns: 3,
  }
  const snapshot: SetupSnapshot = {
    revision: "r1",
    source: "/server/predictions.json",
    scope: "global",
    writable: true,
    fields: { automatic: false },
    overrides: { automatic: false },
    origins: Object.fromEntries(settingKeys.map(k => [k, k === "automatic" ? "preferences" : "default"])) as SetupSnapshot["origins"],
    activeRevision: "r1",
    effective: { ...defaults, automatic: false },
    catalog: [],
    issues: [],
    serviceVersion: "v1",
  }

  let reads = 0
  let saves = 0
  let revisionSeq = 1
  let resolvePendingSave: ((res: HostResponse) => void) | undefined
  const openedSettings: string[] = []
  const commands = new Map<string, any>()
  const pages = new Map<string, any>()

  const host = createFakeHost({
    layout: {
      openSettings: page => {
        openedSettings.push(page)
      },
    },
    server: {
      async rpc(rpcID, method, input, rpcOptions) {
        host.calls.rpc.push({ rpcID, method, input, ...(rpcOptions !== undefined ? { options: rpcOptions } : {}) })
        if (method === "settingsV2") {
          reads += 1
          return rpcOk(structuredClone(snapshot))
        }
        if (method === "saveSettings") {
          saves += 1
          const saveInput = input as SaveInput
          const applySave = () => {
            snapshot.fields = { ...snapshot.fields, ...saveInput.fields }
            snapshot.overrides = { ...snapshot.overrides, ...saveInput.fields }
            snapshot.revision = `r-save-${++revisionSeq}`
            snapshot.activeRevision = snapshot.revision
            snapshot.effective = { ...defaults, ...snapshot.fields } as SetupSnapshot["effective"]
            return rpcOk({ kind: "saved", revision: snapshot.revision, serviceVersion: snapshot.serviceVersion })
          }
          if (options.pendingSave) {
            return await new Promise<HostResponse>(resolve => {
              resolvePendingSave = res => resolve(res)
            }).then(res => {
              if (res.ok) applySave()
              return res
            })
          }
          return applySave()
        }
        if (method === "contextFileStatus") return rpcOk({ set: false })
        if (method === "status") {
          return rpcOk({ enabled: true, automatic: false, debug: false, timeoutMs: 30000, contextTurns: 3, version: "one", warnings: [] })
        }
        return { ok: false, status: 0, text: "", error: `Unmocked RPC: ${method}` }
      },
    },
  })
  host.respond.request(/^\/api\/location$/, okJson({ directory: "/default-dir" }))
  host.emit.routed({
    id: "ses_1",
    serverId: "local",
    directory: "/default-dir",
    status: "idle",
    version: 1,
    messagesVersion: 1,
  })

  const plugin = startDesktopPlugin(host, {
    command: spec => commands.set(spec.id, spec),
    dialog: () => {},
    page: spec => pages.set(spec.id, spec),
  })

  const memo = makeMemoView()
  const render = (targetProp?: string) =>
    pages.get("predictions").render(memo.view, targetProp !== undefined ? { target: targetProp } : {})

  return {
    host,
    snapshot,
    commands,
    openedSettings,
    render,
    get reads() {
      return reads
    },
    get saves() {
      return saves
    },
    resolveSaveSuccess() {
      assert.ok(resolvePendingSave, "pending save exists")
      const resolve = resolvePendingSave
      resolvePendingSave = undefined
      resolve(rpcOk({ kind: "saved", revision: `r-save-${revisionSeq + 1}`, serviceVersion: snapshot.serviceVersion }))
    },
    dispose: () => plugin.dispose(),
  }
}

test("config.updated and plugin.updated reload a clean draft via onInvalidate", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    h.snapshot.fields.automatic = true
    h.snapshot.revision = "r2"
    h.host.emit.event({ type: "config.updated", serverId: "local" })
    await flushMicrotasks()
    assert.equal(h.reads, 2)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true)

    h.snapshot.fields.automatic = false
    h.snapshot.revision = "r3"
    h.host.emit.event({ type: "plugin.updated", serverId: "local" })
    await flushMicrotasks()
    assert.equal(h.reads, 3)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    // Saving does not get wiped by its own config.updated / plugin.updated events.
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: true })
    await findButton(h.render(), "Save changes")!.props.onPress()
    await flushMicrotasks()
    assert.equal(h.saves, 1)
    assert.equal(h.reads, 4, "save() performs 1 readback")
    assert.match(String(findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")?.props), /Saved\. The new settings are active/)

    h.host.emit.event({ type: "config.updated", serverId: "local" })
    h.host.emit.event({ type: "plugin.updated", serverId: "local" })
    await flushMicrotasks()
    assert.equal(h.reads, 4)
    assert.match(String(findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")?.props), /Saved\. The new settings are active/)
  } finally {
    h.dispose()
  }
})

test("opencode-predictions.setup command reloads a clean draft on visit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    h.snapshot.fields.automatic = true
    h.snapshot.revision = "r2"
    h.commands.get("setup")!.run()
    assert.deepEqual(h.openedSettings, ["predictions"])
    await flushMicrotasks()
    assert.equal(h.reads, 2)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true)

    // Setup command right after own save does not wipe lastSave.
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: false })
    await findButton(h.render(), "Save changes")!.props.onPress()
    await flushMicrotasks()
    assert.equal(h.reads, 3)
    h.commands.get("setup")!.run()
    await flushMicrotasks()
    assert.equal(h.reads, 3)
    assert.match(String(findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")?.props), /Saved\. The new settings are active/)
  } finally {
    h.dispose()
  }
})

test("render resuming after a 5s gap reloads a clean draft once per gap", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    // Sub-5s gap does not reload.
    t.mock.timers.tick(4999)
    h.render()
    t.mock.timers.tick(0)
    await flushMicrotasks()
    assert.equal(h.reads, 1)

    // Resuming after >= 5s schedules a single reload outside render.
    h.snapshot.fields.automatic = true
    h.snapshot.revision = "r2"
    t.mock.timers.tick(5000)
    h.render()
    h.render()
    h.render()
    assert.equal(h.reads, 1, "render itself does not synchronously start the load")

    t.mock.timers.tick(0)
    await flushMicrotasks()
    assert.equal(h.reads, 2)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true)
  } finally {
    h.dispose()
  }
})

test("a dirty or saving draft is never reloaded by an event or a visit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness({ pendingSave: true })
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)

    // Dirty draft ignores events, setup command, and 5s+ render gaps.
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: true })
    h.snapshot.fields.automatic = false
    h.host.emit.event({ type: "config.updated", serverId: "local" })
    h.host.emit.event({ type: "plugin.updated", serverId: "local" })
    h.commands.get("setup")!.run()
    t.mock.timers.tick(5000)
    h.render()
    t.mock.timers.tick(0)
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true)

    // Saving draft ignores events, setup command, and 5s+ render gaps.
    const savePromise = findButton(h.render(), "Save changes")!.props.onPress()
    await flushMicrotasks()
    assert.equal(findButton(h.render(), "Saving…")?.props.disabled, true)

    h.host.emit.event({ type: "config.updated", serverId: "local" })
    h.host.emit.event({ type: "plugin.updated", serverId: "local" })
    h.commands.get("setup")!.run()
    t.mock.timers.tick(5000)
    h.render()
    t.mock.timers.tick(0)
    await flushMicrotasks()
    assert.equal(h.reads, 1)

    h.resolveSaveSuccess()
    await savePromise
    await flushMicrotasks()
    // save() itself performs 1 readback (reads === 2); no event/visit reload happened.
    assert.equal(h.reads, 2)
    assert.match(String(findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")?.props), /Saved\. The new settings are active/)

    // Immediate event right after own save does not wipe lastSave.
    h.host.emit.event({ type: "config.updated", serverId: "local" })
    await flushMicrotasks()
    assert.equal(h.reads, 2)
    assert.match(String(findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")?.props), /Saved\. The new settings are active/)
  } finally {
    h.dispose()
  }
})

test("unlisted server with a loaded snapshot and error shows the unavailable row", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)

    h.host.emit.servers([])
    h.commands.get("setup")!.run()
    await flushMicrotasks()
    assert.equal(h.reads, 1, "unlisted server fails before calling settingsV2")

    const tree = h.render()
    assert.ok(findRow(tree, "predictions-unavailable"))
    assert.equal(findRow(tree, "predictions-error"), undefined)
    assert.equal(findSwitch(tree, "Predict After Replies")?.props.disabled, false)
  } finally {
    h.dispose()
  }
})

test("a dirty draft survives a server-list change after a failed load", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    // A refresh while the pinned server is unlisted fails, keeping the snapshot and editable controls.
    h.host.emit.servers([])
    h.commands.get("setup")!.run()
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.ok(findRow(h.render(), "predictions-unavailable"))

    // Editing makes the draft dirty; the server reappearing must not discard the draft.
    findSwitch(h.render(), "Predict After Replies")!.props.onChange({ kind: "change", checked: true })
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true)

    h.snapshot.fields.automatic = false
    h.host.emit.servers([{ key: "local", isLocal: true, current: true }])
    await flushMicrotasks()

    const tree = h.render()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(tree, "Predict After Replies")!.props.checked, true)
    assert.equal(findButton(tree, "Save changes")!.props.disabled, false)
    assert.equal(findRow(tree, "predictions-unavailable"), undefined)
  } finally {
    h.dispose()
  }
})

test("a route change on the same pin does not reload a clean draft", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    h.snapshot.fields.automatic = true
    h.snapshot.revision = "r2"

    // Route changes within the same (server, directory) pin and server-list updates do not reload.
    h.host.emit.routed({
      id: "ses_2",
      serverId: "local",
      directory: "/default-dir",
      status: "idle",
      version: 1,
      messagesVersion: 1,
    })
    h.host.emit.routed(undefined)
    h.host.emit.servers([{ key: "local", isLocal: true, current: true }])
    await flushMicrotasks()

    assert.equal(h.reads, 1)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, false)

    // A config.updated event on the same pin still reloads the clean draft.
    h.host.emit.event({ type: "config.updated", serverId: "local" })
    await flushMicrotasks()
    assert.equal(h.reads, 2)
    assert.equal(findSwitch(h.render(), "Predict After Replies")!.props.checked, true)
  } finally {
    h.dispose()
  }
})

test("rendering every frame never reloads", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createPluginSetupHarness()
  try {
    await flushMicrotasks()
    assert.equal(h.reads, 1)

    // 400 frames at 16ms = 6.4s total elapsed, but no gap >= 5s.
    for (let i = 0; i < 400; i++) {
      t.mock.timers.tick(16)
      h.render()
    }
    t.mock.timers.tick(0)
    await flushMicrotasks()
    assert.equal(h.reads, 1)
  } finally {
    h.dispose()
  }
})

test("status action calls openStatus", async () => {
  const h = createSetupHarness()
  try {
    await h.idle()
    const btn = findButton(h.render(), "Prediction status and preview")
    assert.ok(btn)
    btn.props.onPress()
    assert.equal(h.statusOpens, 1)
  } finally {
    h.dispose()
  }
})
