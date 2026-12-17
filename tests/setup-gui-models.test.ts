import { test } from "node:test"
import assert from "node:assert/strict"
import { registerSetupGUI, setupText, type SetupRegister } from "../src/setup-gui.ts"
import { settingKeys, validateSettings, type SaveInput, type SetupSnapshot } from "../src/setup.ts"
import type { CatalogModel } from "../src/models.ts"
import type { HostResponse } from "../src/adapters/desktop-host.ts"
import { createFakeHost, type FakeHostOverrides } from "./desktop-fake-host.ts"

const waitMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

// Psychoscript does not await press handlers, so a press returns before its action finishes; settle the chain here.
async function press(node: FakeUiNode | undefined) {
  assert.ok(node, "pressed control must exist")
  node.props.onPress()
  await flushMicrotasks(64)
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2500) {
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
    if (n.kind === "dialogHeader") {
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

function findTrigger(root: unknown, name: string): FakeUiNode | undefined {
  return findNode(
    root,
    n => (n.kind === "button" || n.kind === "iconButton") && (n.props?.label ?? n.props?.text) === name,
  )
}

function findEditButton(root: unknown, rowId: string): FakeUiNode | undefined {
  const row = findRow(root, rowId)
  if (!row) return undefined
  return findNode(row, n => n.kind === "button" && n.props?.text === "Edit")
}

function findSwitch(root: unknown, label: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "switch" && n.props?.label === label)
}

function findField(root: unknown, label: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "field" && n.props?.label === label)
}

// ui.text(message, options): the fake host keeps the options object among the children, so read it by shape, not by index.
function textRole(node: FakeUiNode): unknown {
  const options = node.children.find((child): child is { role?: unknown } => typeof child === "object" && child !== null && "role" in child)
  return options?.role
}

function makeMemoView() {
  const cache = new Map<string, { version: string; result: unknown }>()
  return {
    view: {
      Memo(key: string, version: string, build: () => unknown) {
        const hit = cache.get(key)
        if (hit && hit.version === version) return hit.result
        const result = build()
        cache.set(key, { version, result })
        return result
      },
    },
  }
}

type SelectCall = {
  title: string
  body?: string
  placeholder?: string
  value?: string
  options: { value: string; label: string; description?: string; group?: string }[]
}

type MenuCall = {
  anchorKey: string
  label: string
  items: ({ id: string; label: string; icon?: string; disabled?: boolean } | { separator: true })[]
}

type HarnessOptions = {
  fields?: Record<string, unknown>
  catalog?: CatalogModel[]
  writable?: boolean
  reason?: string
  previewError?: boolean
  previewFailsFrom?: number
  confirmAnswer?: boolean
  overrides?: FakeHostOverrides
}

const defaultCatalog: CatalogModel[] = [
  { providerID: "local", id: "family/a", name: "Family A", enabled: true, variants: [{ id: "low" }, { id: "high" }] },
  { providerID: "local", id: "b", name: "Model B", enabled: true, variants: [] },
  { providerID: "paid", id: "long", name: "非常に長いモデル名 ".repeat(8) + "Ünïcødé", enabled: true, variants: [] },
]

function createModelsHarness(options: HarnessOptions = {}) {
  const defaults = {
    enabled: true,
    automatic: true,
    debug: false,
    includeGithubPRContext: false,
    escalation: "manual" as const,
    timeoutMs: 30000,
    contextTurns: 3,
  }

  let currentServer = "local"
  let currentDirectory = "/project"
  let previews = 0
  let predicts = 0
  let requests = 0
  let confirmAnswer = options.confirmAnswer ?? true
  let selectAnswers: (string | null | undefined)[] = []
  let holdSelect = false
  let releaseSelect: (() => void) | undefined
  let queuedMenuAnswer: string | undefined
  let activeDialog: { id: string; data: Record<string, unknown> } | undefined

  const confirms: { title: string; body?: string; confirmLabel?: string; destructive?: boolean }[] = []
  const alerts: { title: string; body?: string }[] = []
  const selects: SelectCall[] = []
  const menus: MenuCall[] = []
  const focusCalls: string[] = []
  const saves: { server: string; directory: string; input: SaveInput }[] = []
  const serverSnapshots = new Map<string, SetupSnapshot>()

  const initialFields = options.fields ?? { automatic: false, models: [["local/family/a#low"], ["local/b"]] }
  const catalog = options.catalog ?? defaultCatalog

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
        catalog: structuredClone(catalog),
        issues: [],
        serviceVersion: "v1",
      })
    }
    return serverSnapshots.get(server)!
  }

  const host = createFakeHost({
    ...options.overrides,
    dialogs: {
      anyOpen: () => activeDialog !== undefined,
      confirm: async spec => {
        confirms.push(spec)
        return confirmAnswer
      },
      alert: async spec => {
        alerts.push(spec)
      },
      select: async spec => {
        selects.push(structuredClone(spec))
        if (holdSelect) {
          holdSelect = false
          await new Promise<void>(resolve => {
            releaseSelect = resolve
          })
        }
        const label = selectAnswers.shift()
        if (label === null || label === undefined) return undefined
        const option = spec.options.find(item => item.label === label)
        assert.ok(option, `Expected select option with label "${label}" in ${JSON.stringify(spec.options.map(o => o.label))}`)
        return option.value
      },
      open: (id, data) => {
        activeDialog = { id, data: data ?? {} }
      },
      close: () => {
        activeDialog = undefined
      },
      ...options.overrides?.dialogs,
    },
    menu: async spec => {
      menus.push(structuredClone(spec))
      const pick = queuedMenuAnswer
      queuedMenuAnswer = undefined
      if (pick === undefined) return undefined
      const item = spec.items.find(
        (entry): entry is { id: string; label: string; icon?: string; disabled?: boolean } =>
          !("separator" in entry) && (entry.label === pick || entry.id === pick),
      )
      assert.ok(item, `Expected menu item "${pick}" in "${spec.label}"`)
      assert.notEqual(item.disabled, true, `Menu item "${pick}" is disabled`)
      return item.id
    },
    layout: {
      openSettings: () => {},
      focus: key => {
        focusCalls.push(key)
      },
      ...options.overrides?.layout,
    },
    server: {
      async request(method, path, body, reqOptions) {
        requests += 1
        host.calls.request.push({ method, path, ...(body !== undefined ? { body } : {}), ...(reqOptions !== undefined ? { options: reqOptions } : {}) })
        return { ok: false, status: 0, text: "", error: `Unmocked request: ${method} ${path}` }
      },
      async rpc(rpcID, method, input, rpcOptions) {
        host.calls.rpc.push({ rpcID, method, input, ...(rpcOptions !== undefined ? { options: rpcOptions } : {}) })
        const server = rpcOptions?.server ?? "local"
        const directory = rpcOptions?.directory ?? "/project"
        if (method === "settingsV2") {
          return rpcOk(structuredClone(makeSnapshot(server)))
        }
        if (method === "previewSettings") {
          previews += 1
          if (options.previewError || (options.previewFailsFrom !== undefined && previews >= options.previewFailsFrom)) {
            return { ok: false, status: 500, text: "preview failed", error: "preview failed" }
          }
          const reqFields = (input as { fields?: { models?: string[][] } }).fields ?? {}
          const modelGroups = reqFields.models ?? []
          return rpcOk({
            groups: modelGroups.map(group => ({
              selectors: group,
              candidates: group
                .filter(entry => !entry.includes("missing"))
                .map((_, index) => ({ providerID: "local", id: `m${index}`, name: "m" })),
            })),
            issues: modelGroups.flatMap((group, g) =>
              group.flatMap((entry, e) =>
                entry.includes("missing")
                  ? [{ field: "models", group: g, entry: e, severity: "warning", code: "no_match", message: "No current models match this selector." }]
                  : [],
              ),
            ),
          })
        }
        if (method === "saveSettings") {
          const saveInput = structuredClone(input) as SaveInput
          saves.push({ server, directory, input: saveInput })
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
          snap.activeRevision = snap.revision
          const models = Array.isArray(nextFields.models)
            ? (nextFields.models as string[][]).map(g => g.join(", "))
            : undefined
          snap.effective = {
            ...defaults,
            ...nextFields,
            ...(models ? { models } : {}),
          } as SetupSnapshot["effective"]
          return rpcOk({ kind: "saved", revision: snap.revision, serviceVersion: snap.serviceVersion })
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

  host.emit.servers([
    { key: "local", isLocal: true, current: true },
    { key: "remote-host", isLocal: false, current: false },
  ])

  let registeredPage: Parameters<SetupRegister["page"]>[0] | undefined
  const registeredDialogs = new Map<string, Parameters<SetupRegister["dialog"]>[0]>()

  const getTarget = () => {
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
    () => {},
  )

  const render = () => {
    assert.ok(registeredPage, "settings page must be registered")
    return registeredPage.render(memo.view, {})
  }

  const renderDialog = () => {
    assert.ok(activeDialog, "expected an open dialog")
    const spec = registeredDialogs.get(activeDialog.id)
    assert.ok(spec, `dialog "${activeDialog.id}" must be registered`)
    return spec.render(activeDialog.data)
  }

  const idle = async () => {
    await waitUntil(() => {
      const tree = render()
      return !findRow(tree, "predictions-loading") && !!findRow(tree, "predictions-save")
    }, "settings page idle")
  }

  const openMenu = async (label: string, pick?: string): Promise<MenuCall> => {
    const trigger = findTrigger(render(), label)
    assert.ok(trigger, `menu trigger "${label}" must exist`)
    assert.equal(trigger.props.menuTrigger, true, `menu trigger "${label}" must set menuTrigger: true`)
    assert.equal(typeof trigger.props.key, "string", `menu trigger "${label}" must set a key for anchoring`)
    queuedMenuAnswer = pick
    const beforeCount = menus.length
    trigger.props.onPress()
    await flushMicrotasks(64)
    assert.equal(menus.length, beforeCount + 1, `menu "${label}" should open`)
    const call = menus.at(-1)!
    assert.equal(call.anchorKey, trigger.props.key)
    assert.equal(call.label, label)
    return call
  }

  const entryTitles = () =>
    findAll(render(), n => n.kind === "settingsRow" && typeof n.props?.id === "string" && n.props.id.startsWith("predictions-entry-"))
      .map(r => r.props.title as string)

  const groupSectionTitles = () =>
    findAll(render(), n => n.kind === "settingsList" && typeof n.props?.title === "string" && n.props.title.startsWith("Group "))
      .map(s => s.props.title as string)

  return {
    host,
    confirms,
    alerts,
    selects,
    menus,
    focusCalls,
    saves,
    get previews() {
      return previews
    },
    get predicts() {
      return predicts
    },
    get requests() {
      return requests
    },
    get dialogOpen() {
      return activeDialog !== undefined
    },
    setConfirmAnswer(val: boolean) {
      confirmAnswer = val
    },
    setSelectAnswers(...answers: (string | null | undefined)[]) {
      selectAnswers = answers
    },
    holdNextSelect() {
      holdSelect = true
    },
    releaseHeldSelect() {
      assert.ok(releaseSelect, "held select exists")
      const release = releaseSelect
      releaseSelect = undefined
      release()
    },
    switchServer(server: string, directory = currentDirectory) {
      currentServer = server
      currentDirectory = directory
      host.emit.routed({
        id: "ses_1",
        serverId: server,
        directory,
        status: "idle",
        version: 1,
        messagesVersion: 1,
      })
    },
    render,
    renderDialog,
    renderDialogWith(data: Record<string, unknown>) {
      const spec = registeredDialogs.get("predictions-pattern")
      assert.ok(spec, "pattern dialog must be registered")
      return spec.render(data)
    },
    idle,
    openMenu,
    entryTitles,
    groupSectionTitles,
    dispose: stop,
  }
}

test("Models opens with a Fallback order row that explains order and cost and offers Add group", async () => {
  const h = createModelsHarness()
  try {
    await h.idle()
    const tree = h.render()
    const modelsRow = findRow(tree, "predictions-models")!
    assert.ok(modelsRow)
    assert.equal(modelsRow.props.title, "Fallback order")
    assert.match(modelsRow.props.description, /top to bottom/)
    assert.match(modelsRow.props.description, /later group is tried when every model above it fails/i)
    assert.match(modelsRow.props.description, /may incur charges/)
    assert.match(modelsRow.props.description, /does not mean it is free/)
    assert.match(modelsRow.props.description, /send(s)? no conversation/)

    const allText = collectTexts(tree).join("\n")
    assert.equal(allText.includes("Add fallback pattern"), false)
    assert.equal(allText.includes("Fallback groups"), false)

    const menuCall = await h.openMenu("Add group")
    assert.deepEqual(
      menuCall.items.map(i => ("separator" in i ? "---" : i.label)),
      ["Model…", "Pattern… (for example provider/family-*)"],
    )
    assert.ok(findTrigger(tree, "Refresh matches"))
  } finally {
    h.dispose()
  }
})

test("each group is a section with a match summary, an Add menu and a group-actions menu", async () => {
  const h = createModelsHarness()
  try {
    await h.idle()
    assert.deepEqual(h.groupSectionTitles(), ["Group 1 — Tried first", "Group 2 — If Group 1 fails"])
    assert.deepEqual(h.entryTitles(), ["1. Family A", "1. Model B"])

    const tree = h.render()
    for (const name of ["Move up", "Move down", "Remove", "Move group up", "Remove group"]) {
      assert.equal(findButton(tree, name), undefined, `no repeated text button "${name}"`)
    }
    for (const name of [
      "Actions for Family A, group 1, entry 1",
      "Actions for Model B, group 2, entry 1",
      "Add to Group 1",
      "Add to Group 2",
      "Group 1 actions",
      "Group 2 actions",
    ]) {
      assert.ok(findTrigger(tree, name), `trigger "${name}" must exist`)
    }

    await waitUntil(() => /1 model matches now/.test(findRow(h.render(), "predictions-group-0")?.props.title ?? ""), "match summary loaded")

    const groupLists = findAll(h.render(), n => n.kind === "settingsList" && typeof n.props?.title === "string" && n.props.title.startsWith("Group "))
    const controls = findAll(groupLists, n => n.kind === "button" || n.kind === "iconButton")
    assert.equal(controls.length, 8, "2 groups with 1 entry each expose 8 controls: Add, group actions, and per-entry Edit plus actions")

    const entryMenu = await h.openMenu("Actions for Family A, group 1, entry 1")
    assert.deepEqual(
      entryMenu.items.map(i => ("separator" in i ? "---" : i.label)),
      ["Move up", "Move down", "---", "Remove"],
    )
    assert.equal((entryMenu.items[0] as { disabled?: boolean }).disabled, true)
  } finally {
    h.dispose()
  }
})

test("group actions move and remove groups; focus follows; removing several models asks first", async () => {
  const h = createModelsHarness({ fields: { models: [["local/family/a#low", "local/b"], ["local/b"]] } })
  try {
    await h.idle()
    const firstMenu = await h.openMenu("Group 1 actions", "Move group down")
    assert.equal((firstMenu.items[0] as { disabled?: boolean }).disabled, true, "first group cannot move up")

    assert.deepEqual(h.entryTitles(), ["1. Model B", "1. Family A", "2. Model B"])
    const focusAfterMove = h.focusCalls.at(-1)
    assert.ok(focusAfterMove)
    assert.equal(findTrigger(h.render(), "Group 2 actions")!.props.key, focusAfterMove)

    h.setConfirmAnswer(false)
    await h.openMenu("Group 2 actions", "Remove group")
    assert.equal(h.confirms.length, 1)
    assert.match(h.confirms[0].body ?? "", /2 models/)
    assert.deepEqual(h.entryTitles(), ["1. Model B", "1. Family A", "2. Model B"])

    h.setConfirmAnswer(true)
    await h.openMenu("Group 2 actions", "Remove group")
    assert.deepEqual(h.entryTitles(), ["1. Model B"])
    assert.equal(findTrigger(h.render(), "Group 1 actions")!.props.key, h.focusCalls.at(-1))

    const confirmsBefore = h.confirms.length
    await h.openMenu("Group 1 actions", "Remove group")
    assert.equal(h.confirms.length, confirmsBefore, "single-model group removes without confirmation")
    assert.equal(findRow(h.render(), "predictions-models")!.props.title, "No models configured")
    assert.equal(findButton(h.render(), "Add a model")!.props.key, h.focusCalls.at(-1))
  } finally {
    h.dispose()
  }
})

test("entry actions reorder within a group and keep focus; removing the last model removes the setting", async () => {
  const h = createModelsHarness({ fields: { models: [["local/family/a#low", "local/b"]] } })
  try {
    await h.idle()
    await h.openMenu("Actions for Model B, group 1, entry 2", "Move up")
    assert.deepEqual(h.entryTitles(), ["1. Model B", "2. Family A"])
    assert.equal(findTrigger(h.render(), "Actions for Model B, group 1, entry 1")!.props.key, h.focusCalls.at(-1))

    await h.openMenu("Actions for Model B, group 1, entry 1", "Remove")
    assert.deepEqual(h.entryTitles(), ["1. Family A"])
    assert.equal(findTrigger(h.render(), "Actions for Family A, group 1, entry 1")!.props.key, h.focusCalls.at(-1))

    await h.openMenu("Actions for Family A, group 1, entry 1", "Remove")
    assert.equal(findRow(h.render(), "predictions-models")!.props.title, "No models configured")
    assert.equal(findButton(h.render(), "Add a model")!.props.key, h.focusCalls.at(-1))

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "saved removal")
    assert.deepEqual(h.saves[0].input, { revision: "r1", fields: {}, removeModels: true })
  } finally {
    h.dispose()
  }
})

test("Add group and per-group Add menu add patterns and models to the right destination", async () => {
  const h = createModelsHarness({ fields: { models: [["local/b"]] } })
  try {
    await h.idle()
    await h.openMenu("Add to Group 1", "Pattern… (for example provider/family-*)")
    assert.equal(h.dialogOpen, true)
    let dialogTree = h.renderDialog()
    assert.ok(collectTexts(dialogTree).includes("Add a model pattern"))
    findField(dialogTree, "Model pattern")!.props.editor.set("local/family-*")
    dialogTree = h.renderDialog()
    await press(findButton(dialogTree, "Add pattern")!)
    assert.equal(h.dialogOpen, false)
    assert.deepEqual(h.entryTitles(), ["1. Model B", "2. local/family-*"])

    h.setSelectAnswers("Family A", "Default reasoning")
    await h.openMenu("Add group", "Model…")
    await waitUntil(() => h.entryTitles().length === 3, "model added as new group")
    assert.deepEqual(h.entryTitles(), ["1. Model B", "2. local/family-*", "1. Family A"])
    assert.deepEqual(h.groupSectionTitles(), ["Group 1 — Tried first", "Group 2 — If Group 1 fails"])
  } finally {
    h.dispose()
  }
})

test("Add a model picks a model then a reasoning level", async () => {
  const h = createModelsHarness({ fields: {} })
  try {
    await h.idle()
    h.setSelectAnswers("Family A", "high")
    await press(findButton(h.render(), "Add a model")!)

    assert.equal(h.selects.length, 2)
    const [model, reasoning] = h.selects
    assert.equal(model.title, "Add a model")
    assert.equal(model.placeholder, "Search by provider or model name")
    assert.equal(model.value, undefined)
    assert.deepEqual(
      model.options.find(o => o.label === "Family A"),
      { value: "local/family/a", label: "Family A", description: "local/family/a", group: "local" },
    )
    assert.equal(reasoning.title, "Reasoning for Family A")
    assert.deepEqual(reasoning.options.map(o => o.label), ["Default reasoning", "low", "high"])
    assert.equal(h.dialogOpen, false)

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "model saved")
    assert.deepEqual(h.saves[0].input.fields, { models: [["local/family/a#high"]] })
  } finally {
    h.dispose()
  }
})

test("a model without reasoning levels needs one pick, and a disabled model says so", async () => {
  const h = createModelsHarness({
    fields: {},
    catalog: [
      { providerID: "local", id: "b", name: "Model B", enabled: true, variants: [] },
      { providerID: "off", id: "c", name: "Model C", enabled: false, variants: [] },
    ],
  })
  try {
    await h.idle()
    h.setSelectAnswers("Model B")
    await press(findButton(h.render(), "Add a model")!)

    assert.equal(h.selects.length, 1)
    assert.equal(h.selects[0].options.find(o => o.label === "Model C")?.description, "off/c — disabled")
    assert.deepEqual(h.entryTitles(), ["1. Model B"])
  } finally {
    h.dispose()
  }
})

test("dismissing the reasoning step adds nothing", async () => {
  const h = createModelsHarness({ fields: {} })
  try {
    await h.idle()
    h.setSelectAnswers("Family A", null)
    await press(findButton(h.render(), "Add a model")!)

    assert.equal(h.selects.length, 2)
    assert.deepEqual(h.entryTitles(), [])
    assert.equal(findButton(h.render(), "Save changes")!.props.disabled, true)
  } finally {
    h.dispose()
  }
})

test("an empty catalog explains itself", async () => {
  const h = createModelsHarness({ fields: {}, catalog: [] })
  try {
    await h.idle()
    await press(findButton(h.render(), "Add a model")!)

    assert.equal(h.alerts.length, 1)
    assert.equal(h.selects.length, 0)
    assert.match(`${h.alerts[0].title} ${h.alerts[0].body ?? ""}`, /pattern/i)
    assert.deepEqual(h.entryTitles(), [])
  } finally {
    h.dispose()
  }
})

test("Edit on a model reopens the pickers on the current choice", async () => {
  const h = createModelsHarness({ fields: { models: [["local/family/a#low"]] } })
  try {
    await h.idle()
    const desc = findRow(h.render(), "predictions-entry-0-0")!.props.description as string
    assert.match(desc, /local\/family\/a.*Reasoning: low/)
    assert.doesNotMatch(desc, /#low/)

    h.setSelectAnswers("Family A", "high")
    await press(findEditButton(h.render(), "predictions-entry-0-0")!)

    assert.equal(h.selects.length, 2)
    const [model, reasoning] = h.selects
    assert.equal(model.title, "Change model")
    assert.equal(model.value, "local/family/a")
    assert.equal(reasoning.title, "Reasoning for Family A")
    assert.equal(reasoning.value, "low")

    const updatedDesc = findRow(h.render(), "predictions-entry-0-0")!.props.description as string
    assert.match(updatedDesc, /Reasoning: high/)
    assert.equal(findEditButton(h.render(), "predictions-entry-0-0")!.props.key, h.focusCalls.at(-1))

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "edited model saved")
    assert.deepEqual(h.saves[0].input.fields, { models: [["local/family/a#high"]] })
  } finally {
    h.dispose()
  }
})

test("Edit on a pattern opens the pattern dialog filled in", async () => {
  const h = createModelsHarness({ fields: { models: [["local/family-*"]] } })
  try {
    await h.idle()
    assert.match(findRow(h.render(), "predictions-entry-0-0")!.props.description, /Pattern/)
    await press(findEditButton(h.render(), "predictions-entry-0-0")!)

    assert.equal(h.dialogOpen, true)
    let dialogTree = h.renderDialog()
    assert.ok(collectTexts(dialogTree).includes("Edit model pattern"))
    const field = findField(dialogTree, "Model pattern")!
    assert.equal(field.props.editor.text(), "local/family-*")

    field.props.editor.set("local/b*")
    dialogTree = h.renderDialog()
    await press(findButton(dialogTree, "Save pattern")!)

    assert.equal(h.dialogOpen, false)
    assert.deepEqual(h.entryTitles(), ["1. local/b*"])
    assert.equal(h.selects.length, 0)
  } finally {
    h.dispose()
  }
})

test("Edit on a model that left the catalog falls back to the pattern dialog", async () => {
  const h = createModelsHarness({ fields: { models: [["local/gone#low"]] } })
  try {
    await h.idle()
    await press(findEditButton(h.render(), "predictions-entry-0-0")!)
    assert.equal(h.dialogOpen, true)
    const dialogTree = h.renderDialog()
    assert.ok(collectTexts(dialogTree).includes("Edit model pattern"))
    assert.equal(findField(dialogTree, "Model pattern")!.props.editor.text(), "local/gone#low")
  } finally {
    h.dispose()
  }
})

test("Edit replaces only the entry at its own position", async () => {
  const h = createModelsHarness({ fields: { models: [["local/b", "local/b"]] } })
  try {
    await h.idle()
    h.setSelectAnswers("Family A", "Default reasoning")
    await press(findEditButton(h.render(), "predictions-entry-0-1")!)
    assert.deepEqual(h.entryTitles(), ["1. Model B", "2. Family A"])
  } finally {
    h.dispose()
  }
})

test("each Edit button names the entry it edits", async () => {
  const h = createModelsHarness({
    fields: { models: [["local/family/a#low", "local/family/a#high"], ["local/family-*"]] },
  })
  try {
    await h.idle()
    const tree = h.render()
    assert.equal(findEditButton(tree, "predictions-entry-0-0")!.props.label, "Edit Family A, group 1, entry 1")
    assert.equal(findEditButton(tree, "predictions-entry-0-1")!.props.label, "Edit Family A, group 1, entry 2")
    assert.equal(findEditButton(tree, "predictions-entry-1-0")!.props.label, "Edit local/family-*, group 2, entry 1")
  } finally {
    h.dispose()
  }
})

test("Edit and model controls are disabled when read-only", async () => {
  const h = createModelsHarness({ writable: false })
  try {
    await h.idle()
    const tree = h.render()
    assert.equal(findEditButton(tree, "predictions-entry-0-0")!.props.disabled, true)
    assert.equal(findTrigger(tree, "Add group")!.props.disabled, true)
    assert.equal(findTrigger(tree, "Refresh matches")!.props.disabled, true)
    assert.equal(findTrigger(tree, "Add to Group 1")!.props.disabled, true)
    assert.equal(findTrigger(tree, "Group 1 actions")!.props.disabled, true)
    assert.equal(findTrigger(tree, "Actions for Family A, group 1, entry 1")!.props.disabled, true)
  } finally {
    h.dispose()
  }
})

test("a picker result is dropped when the page switched server while it was open", async () => {
  const h = createModelsHarness({ fields: { models: [["local/b"]] } })
  try {
    await h.idle()
    h.holdNextSelect()
    h.setSelectAnswers("Family A", "high")
    findEditButton(h.render(), "predictions-entry-0-0")!.props.onPress()
    await waitUntil(() => h.selects.length === 1, "picker opened")

    h.switchServer("remote-host")
    await waitUntil(() => collectTexts(h.render()).some(t => /remote-host/.test(t)), "switched to remote-host")
    await h.idle()

    h.releaseHeldSelect()
    await flushMicrotasks()

    assert.deepEqual(h.entryTitles(), ["1. Model B"])
    assert.equal(findButton(h.render(), "Save changes")!.props.disabled, true)
  } finally {
    h.dispose()
  }
})

test("patterns stay patterns, invalid ones are blocked, zero-match warnings stay visible", async () => {
  const h = createModelsHarness({ fields: {} })
  try {
    await h.idle()
    await press(findButton(h.render(), "Add model pattern")!)
    assert.equal(h.dialogOpen, true)

    let dialogTree = h.renderDialog()
    const field = findField(dialogTree, "Model pattern")!
    field.props.editor.set("no-slash")
    dialogTree = h.renderDialog()
    assert.equal(findField(dialogTree, "Model pattern")!.props.invalid, true)
    assert.equal(findButton(dialogTree, "Add pattern")!.props.disabled, true)
    const problem = validateSettings({ models: [["no-slash"]] })[0]?.message
    assert.ok(problem, "validation names the invalid pattern")
    const problemText = findNode(dialogTree, n => n.kind === "text" && n.props === problem)
    assert.ok(problemText, "the validation message is shown under the field")
    assert.equal(textRole(problemText), "alert")

    field.props.editor.set("local/missing-*")
    dialogTree = h.renderDialog()
    assert.equal(findField(dialogTree, "Model pattern")!.props.invalid, false)
    assert.equal(findButton(dialogTree, "Add pattern")!.props.disabled, false)
    await press(findButton(dialogTree, "Add pattern")!)

    assert.equal(h.dialogOpen, false)
    await waitUntil(
      () => collectTexts(findRow(h.render(), "predictions-entry-0-0")).some(t => /No current models match/.test(t)),
      "zero-match warning visible",
    )
    assert.deepEqual(h.entryTitles(), ["1. local/missing-*"])

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "pattern saved")
    assert.deepEqual(h.saves[0].input.fields, { models: [["local/missing-*"]] })
  } finally {
    h.dispose()
  }
})

test("warnings carry an icon and text, not colour alone", async () => {
  const h = createModelsHarness({ fields: { models: [["local/b"], ["local/missing-*"]] } })
  try {
    await h.idle()
    await waitUntil(
      () => collectTexts(findRow(h.render(), "predictions-entry-1-0")).some(t => /No current models match/.test(t)),
      "entry warning rendered",
    )
    const entryRow = findRow(h.render(), "predictions-entry-1-0")!
    assert.ok(findNode(entryRow, n => n.kind === "icon" && n.props === "outline-hexagonal-warning"))
    assert.match(findRow(h.render(), "predictions-group-1")!.props.title, /0 models match now/)
  } finally {
    h.dispose()
  }
})

test("match counts appear after load and come back after any edit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const h = createModelsHarness()
  try {
    await flushMicrotasks()
    assert.ok(findRow(h.render(), "predictions-group-0"))
    assert.equal(h.previews, 0, "preview waits for debounce")

    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.equal(h.previews, 1)
    assert.match(findRow(h.render(), "predictions-group-0")!.props.title, /1 model matches now/)

    findSwitch(h.render(), "Enable Predictions")!.props.onChange({ kind: "change", checked: false })
    assert.equal(findRow(h.render(), "predictions-group-0")!.props.title, "Counting matches…")
    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.equal(h.previews, 2)
    assert.match(findRow(h.render(), "predictions-group-0")!.props.title, /1 model matches now/)

    findButton(h.render(), "Discard changes")!.props.onPress()
    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.equal(h.previews, 3)
    assert.match(findRow(h.render(), "predictions-group-0")!.props.title, /1 model matches now/)

    assert.equal(h.predicts, 0)
    assert.equal(h.requests, 0)
  } finally {
    h.dispose()
  }
})

test("long Unicode model names stay complete", async () => {
  const h = createModelsHarness({ fields: { models: [["paid/long"]] } })
  try {
    await h.idle()
    const title = findRow(h.render(), "predictions-entry-0-0")!.props.title as string
    assert.match(title, /^1\. 非常に長いモデル名/)
    assert.match(title, /Ünïcødé$/)
  } finally {
    h.dispose()
  }
})

test("menu labels and disabled states reflect current position after moves and removals", async () => {
  const h = createModelsHarness({ fields: { models: [["local/family/a#low", "local/b", "local/family/a#high"]] } })
  try {
    await h.idle()
    await h.openMenu("Actions for Family A, group 1, entry 1", "Move down")
    assert.deepEqual(h.entryTitles(), ["1. Model B", "2. Family A", "3. Family A"])

    const tree = h.render()
    for (const name of [
      "Actions for Model B, group 1, entry 1",
      "Actions for Family A, group 1, entry 2",
      "Actions for Family A, group 1, entry 3",
    ]) {
      assert.ok(findTrigger(tree, name), name)
    }

    const thirdMenu = await h.openMenu("Actions for Family A, group 1, entry 3", "Move up")
    assert.equal((thirdMenu.items[1] as { disabled?: boolean }).disabled, true, "last entry cannot move down")

    await h.openMenu("Actions for Model B, group 1, entry 1", "Remove")
    assert.deepEqual(h.entryTitles(), ["1. Family A", "2. Family A"])
    assert.equal(findTrigger(h.render(), "Actions for Family A, group 1, entry 3"), undefined)
    assert.ok(findTrigger(h.render(), "Actions for Family A, group 1, entry 1"))
    assert.ok(findTrigger(h.render(), "Actions for Family A, group 1, entry 2"))
  } finally {
    h.dispose()
  }
})

test("previewError shows status message and unavailable match summary", async () => {
  const h = createModelsHarness({ previewError: true })
  try {
    await h.idle()
    await waitUntil(() => /Match count unavailable/.test(findRow(h.render(), "predictions-group-0")?.props.title ?? ""), "previewError shown")
    assert.ok(collectTexts(h.render()).some(t => /Model preview is unavailable/.test(t)))
  } finally {
    h.dispose()
  }
})

test("rendering the pattern dialog only reads: a foreign session never overwrites the field", async () => {
  const h = createModelsHarness({ fields: {} })
  try {
    await h.idle()
    await press(findButton(h.render(), "Add model pattern"))
    findField(h.renderDialog(), "Model pattern")!.props.editor.set("local/keep-*")

    h.renderDialogWith({ sessionId: 999, initial: "other" })
    h.renderDialogWith({ initial: "other" })

    assert.equal(findField(h.renderDialog(), "Model pattern")!.props.editor.text(), "local/keep-*")
  } finally {
    h.dispose()
  }
})

test("a pattern dialog without its live session closes and changes nothing", async () => {
  const h = createModelsHarness({ fields: {} })
  try {
    await h.idle()
    await press(findButton(h.render(), "Add model pattern"))
    findField(h.renderDialog(), "Model pattern")!.props.editor.set("local/stale-*")
    let foreignDone = 0

    await press(
      findButton(
        h.renderDialogWith({
          sessionId: 999,
          onDone: () => {
            foreignDone += 1
          },
        }),
        "Add pattern",
      ),
    )

    assert.equal(h.dialogOpen, false)
    assert.equal(foreignDone, 0)
    assert.deepEqual(h.entryTitles(), [])
  } finally {
    h.dispose()
  }
})

test("a pattern picked for Edit applies only after the dialog has closed", async () => {
  const dialogOpenAtFocus: boolean[] = []
  const probe: { dialogOpen?: () => boolean } = {}
  const h = createModelsHarness({
    fields: { models: [["local/family-*"]] },
    overrides: {
      layout: {
        focus: key => {
          if (key.endsWith("-edit")) dialogOpenAtFocus.push(probe.dialogOpen?.() ?? true)
        },
      },
    },
  })
  probe.dialogOpen = () => h.dialogOpen
  try {
    await h.idle()
    await press(findEditButton(h.render(), "predictions-entry-0-0"))
    findField(h.renderDialog(), "Model pattern")!.props.editor.set("local/b*")

    await press(findButton(h.renderDialog(), "Save pattern"))

    assert.deepEqual(h.entryTitles(), ["1. local/b*"])
    assert.deepEqual(dialogOpenAtFocus, [false])
  } finally {
    h.dispose()
  }
})

test("a pattern dialog result is dropped when the page switched server while the dialog was open", async () => {
  const h = createModelsHarness({ fields: {} })
  try {
    await h.idle()
    await press(findButton(h.render(), "Add model pattern"))
    findField(h.renderDialog(), "Model pattern")!.props.editor.set("local/late-*")
    h.switchServer("remote-host")
    await h.idle()

    await press(findButton(h.renderDialog(), "Add pattern"))

    assert.equal(h.dialogOpen, false)
    assert.deepEqual(h.entryTitles(), [])
    assert.equal(findButton(h.render(), "Save changes")!.props.disabled, true)
  } finally {
    h.dispose()
  }
})

test("a remove-several-models confirmation is dropped when the page switched server while it was open", async () => {
  let answerConfirm: ((answer: boolean) => void) | undefined
  const h = createModelsHarness({
    fields: { models: [["local/b", "local/family/a#low"]] },
    overrides: {
      dialogs: {
        confirm: () =>
          new Promise<boolean>(resolve => {
            answerConfirm = resolve
          }),
      },
    },
  })
  try {
    await h.idle()
    await h.openMenu("Group 1 actions", "Remove group")
    await waitUntil(() => answerConfirm !== undefined, "confirmation opened")

    h.switchServer("remote-host")
    await h.idle()
    answerConfirm!(true)
    await flushMicrotasks()

    assert.deepEqual(h.entryTitles(), ["1. Model B", "2. Family A"])
    assert.equal(h.saves.length, 0)
  } finally {
    h.dispose()
  }
})

test("a failed action reports a safe toast instead of an unhandled rejection", async () => {
  const h = createModelsHarness({
    fields: {},
    overrides: {
      dialogs: {
        select: async () => {
          throw new Error("provider secret detail")
        },
      },
    },
  })
  try {
    await h.idle()
    await press(findButton(h.render(), "Add a model"))
    await waitUntil(() => h.host.calls.toasts.length === 1, "failure toast")

    const [toast] = h.host.calls.toasts
    assert.equal(toast.title, "Could not complete that action. Try again.")
    assert.equal(toast.variant, "error")
    assert.equal(toast.duration, 8)
    assert.equal(toast.persistent, false)
    assert.equal(toast.description, undefined)
    assert.doesNotMatch(JSON.stringify(toast), /provider secret/)
    assert.deepEqual(h.entryTitles(), [])
  } finally {
    h.dispose()
  }
})

test("Refresh matches is disabled while the counts are recomputed", async () => {
  const h = createModelsHarness()
  try {
    await h.idle()
    const refresh = () => findTrigger(h.render(), "Refresh matches")!
    assert.equal(refresh().props.disabled, false)
    assert.equal("busy" in refresh().props, false)

    refresh().props.onPress()
    assert.equal(refresh().props.disabled, true)

    await flushMicrotasks(64)
    assert.equal(refresh().props.disabled, false)
  } finally {
    h.dispose()
  }
})

test("a failed preview leaves no stale match count", async () => {
  const h = createModelsHarness({ previewFailsFrom: 2 })
  try {
    await h.idle()
    await waitUntil(() => /1 model matches now/.test(findRow(h.render(), "predictions-group-0")?.props.title ?? ""), "first count shown")

    await press(findTrigger(h.render(), "Refresh matches"))

    assert.equal(findRow(h.render(), "predictions-group-0")!.props.title, "Match count unavailable")
    assert.ok(collectTexts(h.render()).some(t => /Model preview is unavailable/.test(t)))
    assert.equal(h.previews, 2)
  } finally {
    h.dispose()
  }
})

test("disposing the page cancels the pending match preview", async t => {
  const scheduled: { handle: unknown; ms: unknown }[] = []
  const cleared: unknown[] = []
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
    const handle = realSetTimeout(callback, ms)
    scheduled.push({ handle, ms })
    return handle
  })
  t.mock.method(globalThis, "clearTimeout", (handle?: unknown) => {
    cleared.push(handle)
    realClearTimeout(handle as ReturnType<typeof realSetTimeout>)
  })

  const h = createModelsHarness()
  try {
    await h.idle()
    const pending = scheduled.filter(item => item.ms === 300).at(-1)
    assert.ok(pending, "load schedules the debounced preview")

    h.dispose()
    assert.ok(cleared.includes(pending.handle), "dispose clears the pending preview timer")
    await waitMs(350)
    assert.equal(h.previews, 0)
  } finally {
    h.dispose()
  }
})
