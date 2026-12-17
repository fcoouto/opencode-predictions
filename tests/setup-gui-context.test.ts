import { test } from "node:test"
import assert from "node:assert/strict"
import { registerSetupGUI, type SetupRegister } from "../src/setup-gui.ts"
import { contextFileText, setupText } from "../src/setup-copy.ts"
import type { HostResponse } from "../src/adapters/desktop-host.ts"
import { settingKeys, type ContextFileStatus, type SaveInput, type SetupSnapshot } from "../src/setup.ts"
import { createFakeHost, type FakeHostOverrides } from "./desktop-fake-host.ts"

const waitMs = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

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

function collectRowTexts(rowNode: FakeUiNode | undefined): string[] {
  if (!rowNode) return []
  const texts: string[] = []
  walkNodes(rowNode, n => {
    if (n.kind === "text" && typeof n.props === "string") texts.push(n.props)
    if (n.kind === "settingsRow") {
      if (typeof n.props?.title === "string") texts.push(n.props.title)
      if (typeof n.props?.description === "string") texts.push(n.props.description)
    }
    if (n.kind === "button" && typeof n.props?.text === "string") texts.push(n.props.text)
  })
  return texts
}

function collectAlerts(node: unknown): string[] {
  const alerts: string[] = []
  walkNodes(node, n => {
    if (n.kind === "text" && typeof n.props === "string" && (n.children[0] as any)?.role === "alert") {
      alerts.push(n.props)
    }
  })
  return alerts
}

function findRow(root: unknown, id: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "settingsRow" && n.props?.id === id)
}

function findButton(root: unknown, text: string): FakeUiNode | undefined {
  return findNode(root, n => n.kind === "button" && n.props?.text === text)
}

function findAllButtons(root: unknown): FakeUiNode[] {
  return findAll(root, n => n.kind === "button")
}

function makeMemoView() {
  const cache = new Map<string, { version: string; result: unknown }>()
  return {
    Memo(key: string, version: string, build: () => unknown) {
      const hit = cache.get(key)
      if (hit && hit.version === version) return hit.result
      const result = build()
      cache.set(key, { version, result })
      return result
    },
  }
}

type ContextReply = ContextFileStatus | "unsupported" | "unavailable"

type ContextHarnessOptions = {
  context?: ContextReply | (() => ContextReply | Promise<ContextReply>)
  writable?: boolean
  remote?: boolean
  directory?: string
  platform?: string
  saveKind?: "saved" | "unsafe_context_once"
  revealResult?: boolean | ((path: string) => boolean)
  openPathResult?: boolean | ((path: string) => boolean)
  overrides?: FakeHostOverrides
}

function createContextHarness(options: ContextHarnessOptions = {}) {
  const defaults = {
    enabled: true,
    automatic: true,
    debug: false,
    includeGithubPRContext: false,
    escalation: "manual" as const,
    timeoutMs: 30000,
    contextTurns: 3,
  }

  let currentContext: ContextReply | (() => ContextReply | Promise<ContextReply>) =
    options.context ?? { set: false }
  let contextReads = 0
  const saves: SaveInput[] = []
  const reveals: string[] = []
  const openedPaths: string[] = []

  const snapshot: SetupSnapshot = {
    revision: "r1",
    source: "/server/predictions.json",
    scope: "global",
    writable: options.writable ?? true,
    ...(options.writable === false ? { reason: "This configuration source is not verified for setup writes." } : {}),
    fields: { automatic: false },
    overrides: { automatic: false },
    origins: Object.fromEntries(settingKeys.map(k => [k, k === "automatic" ? "preferences" : "default"])) as SetupSnapshot["origins"],
    activeRevision: "r1",
    effective: { ...defaults, automatic: false } as SetupSnapshot["effective"],
    catalog: [],
    issues: [],
    serviceVersion: "v1",
  }

  const host = createFakeHost({
    ...options.overrides,
    system: {
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      reveal(path) {
        reveals.push(path)
        if (typeof options.revealResult === "function") return options.revealResult(path)
        return options.revealResult ?? true
      },
      openPath(path) {
        openedPaths.push(path)
        if (typeof options.openPathResult === "function") return options.openPathResult(path)
        return options.openPathResult ?? true
      },
      ...options.overrides?.system,
    },
    server: {
      async rpc(rpcID, method, input, rpcOptions) {
        host.calls.rpc.push({ rpcID, method, input, ...(rpcOptions !== undefined ? { options: rpcOptions } : {}) })
        if (method === "settingsV2") {
          return rpcOk(structuredClone(snapshot))
        }
        if (method === "contextFileStatus") {
          contextReads += 1
          const reply = typeof currentContext === "function" ? await currentContext() : currentContext
          if (reply === "unsupported") {
            return rpcErr("rpc.method_not_found", "Unknown RPC method: contextFileStatus", 404)
          }
          if (reply === "unavailable") {
            return rpcErr("rpc.internal", "Context file status failed", 500)
          }
          return rpcOk(reply)
        }
        if (method === "saveSettings") {
          const saveInput = structuredClone(input) as SaveInput
          saves.push(saveInput)
          if (options.saveKind === "unsafe_context_once" && saves.length === 1) {
            return rpcOk({
              kind: "invalid",
              issues: [{
                field: "contextFile",
                severity: "error",
                code: "unsafe_context_file",
                message: "predictions-context.md exists but is not safe to use: it is a link. Fix or remove it, then save again.",
              }],
            })
          }
          const nextFields = { ...snapshot.fields, ...saveInput.fields }
          const nextOverrides = { ...snapshot.overrides, ...saveInput.fields }
          snapshot.fields = nextFields
          snapshot.overrides = nextOverrides
          snapshot.revision = `r${saves.length + 1}`
          snapshot.activeRevision = snapshot.revision
          snapshot.serviceVersion = `v${saves.length + 1}`
          snapshot.effective = { ...defaults, ...nextFields } as SetupSnapshot["effective"]
          if (saveInput.contextFile === "managed") {
            currentContext = {
              set: true,
              path: "~/predictions-context.md",
              absolute: "/Users/tester/predictions-context.md",
              managed: true,
              state: "empty",
              bytes: 0,
            }
          } else if (saveInput.contextFile === "none") {
            currentContext = { set: false }
          }
          return rpcOk({ kind: "saved", revision: snapshot.revision, serviceVersion: snapshot.serviceVersion })
        }
        if (method === "previewSettings") return rpcOk({ groups: [], issues: [] })
        return { ok: false, status: 0, text: "", error: `Unmocked RPC: ${method}` }
      },
      ...options.overrides?.server,
    },
  })

  host.emit.servers([
    { key: "local", isLocal: true, current: !options.remote },
    { key: "remote-host", isLocal: false, current: !!options.remote },
  ])

  const target = {
    server: options.remote ? "remote-host" : "local",
    directory: options.directory ?? "/project",
    local: !options.remote,
  }

  let registeredPage: Parameters<SetupRegister["page"]>[0] | undefined
  const stop = registerSetupGUI(
    host,
    {
      page(spec) {
        registeredPage = spec
      },
      dialog() {},
    },
    () => target,
    () => {},
  )

  const memo = makeMemoView()
  const render = () => {
    assert.ok(registeredPage, "settings page must be registered")
    return registeredPage.render(memo, {})
  }

  const openAdvanced = async () => {
    await waitUntil(() => {
      const tree = render()
      return !findRow(tree, "predictions-loading") && !!findRow(tree, "predictions-advanced")
    }, "settings page loaded")
    const showBtn = findButton(render(), "Show advanced settings")
    if (showBtn) showBtn.props.onPress()
    await waitUntil(() => !!findRow(render(), "predictions-advanced-context-file"), "context file row rendered")
  }

  const contextRow = () => findRow(render(), "predictions-advanced-context-file")

  return {
    host,
    saves,
    reveals,
    openedPaths,
    get contextReads() {
      return contextReads
    },
    setContext(next: ContextReply | (() => ContextReply | Promise<ContextReply>)) {
      currentContext = next
    },
    render,
    openAdvanced,
    contextRow,
    dispose: stop,
  }
}

const okConfigFile: ContextFileStatus = {
  set: true,
  path: "~/.config/opencode/predictions-context.md",
  absolute: "/Users/tester/.config/opencode/predictions-context.md",
  managed: true,
  state: "ok",
  bytes: 1204,
}

test("shows a loader and checking copy until the status arrives", async () => {
  const gate = deferred<ContextReply>()
  const h = createContextHarness({ context: () => gate.promise })
  try {
    await waitUntil(() => !!findRow(h.render(), "predictions-advanced"), "advanced toggle ready")
    findButton(h.render(), "Show advanced settings")!.props.onPress()

    const row = h.contextRow()
    assert.ok(row, "context file row must render while checking")
    assert.match(collectRowTexts(row).join("\n"), /Checking the context file…/)
    assert.ok(findNode(row, n => n.kind === "loader"), "shows loader while checking")

    gate.resolve({ set: false })
    await waitUntil(() => !findNode(h.contextRow(), n => n.kind === "loader"), "checking completed")
    assert.match(collectRowTexts(h.contextRow()).join("\n"), /Standing notes about you and your work/)
  } finally {
    h.dispose()
  }
})

test("not set: Use a context file stages managed, Undo clears it, Save sends managed", async () => {
  const h = createContextHarness({ context: { set: false } })
  try {
    await h.openAdvanced()
    assert.match(collectRowTexts(h.contextRow()).join("\n"), new RegExp(setupText.contextFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))

    findButton(h.contextRow(), "Use a context file")!.props.onPress()
    assert.match(collectRowTexts(h.contextRow()).join("\n"), /Save will use predictions-context\.md\. If it already exists, its current text will be sent with predictions\./)
    assert.equal(findButton(h.render(), "Save changes")!.props.disabled, false)

    findButton(h.contextRow(), "Undo")!.props.onPress()
    assert.equal(findButton(h.render(), "Save changes")!.props.disabled, true)
    assert.ok(findButton(h.contextRow(), "Use a context file"))

    findButton(h.contextRow(), "Use a context file")!.props.onPress()
    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "managed save sent")

    assert.equal(h.saves[0].contextFile, "managed")
    assert.deepEqual(h.saves[0].fields, {})

    await waitUntil(
      () => /Empty — nothing is sent until you add text\./.test(collectRowTexts(h.contextRow()).join("\n")),
      "context status refreshed after save",
    )
    assert.match(collectRowTexts(h.contextRow()).join("\n"), /~\/predictions-context\.md/)
  } finally {
    h.dispose()
  }
})

test("set and ok: shows path and bytes; Show reveals the absolute path; Stop using stages none", async () => {
  const h = createContextHarness({ context: okConfigFile })
  try {
    await h.openAdvanced()
    const rowText = collectRowTexts(h.contextRow()).join("\n")
    assert.match(rowText, /~\/\.config\/opencode\/predictions-context\.md · 1,204 of 8,192 bytes/)
    assert.equal(findButton(h.contextRow(), "Use a context file"), undefined)

    findButton(h.contextRow(), "Show in Finder")!.props.onPress()
    assert.deepEqual(h.reveals, [okConfigFile.absolute])

    findButton(h.contextRow(), "Stop using")!.props.onPress()
    assert.match(collectRowTexts(h.contextRow()).join("\n"), /The context file will stop being used when you save\. The file stays on disk\./)
    assert.ok(findButton(h.contextRow(), "Undo"))

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "none save sent")
    assert.equal(h.saves[0].contextFile, "none")
  } finally {
    h.dispose()
  }
})

test("Open file only for a file inside the active workspace on a local server", async () => {
  const cases: { name: string; directory: string; file: ContextFileStatus; open: boolean; reveal: boolean }[] = [
    {
      name: "managed file in config folder gets Show only, no Open",
      directory: "/project",
      file: okConfigFile,
      open: false,
      reveal: true,
    },
    {
      name: "managed file inside active workspace gets Open and Show",
      directory: "/project",
      file: { set: true, path: ".opencode/predictions-context.md", absolute: "/project/.opencode/predictions-context.md", managed: true, state: "ok", bytes: 42 },
      open: true,
      reveal: true,
    },
    {
      name: "hand-set .md inside active workspace gets Open and Show",
      directory: "/project",
      file: { set: true, path: "notes/context.md", absolute: "/project/notes/context.md", managed: false, state: "ok", bytes: 12 },
      open: true,
      reveal: true,
    },
    {
      name: "hand-set .MARKDOWN inside active workspace gets Open",
      directory: "/project",
      file: { set: true, path: "CONTEXT.MARKDOWN", absolute: "/project/CONTEXT.MARKDOWN", managed: false, state: "ok", bytes: 12 },
      open: true,
      reveal: true,
    },
    {
      name: "hand-set .Txt inside active workspace gets Open",
      directory: "/project",
      file: { set: true, path: "notes.Txt", absolute: "/project/notes.Txt", managed: false, state: "ok", bytes: 12 },
      open: true,
      reveal: true,
    },
    {
      name: "hand-set .sh inside active workspace gets Show only, no Open",
      directory: "/project",
      file: { set: true, path: "run.sh", absolute: "/project/run.sh", managed: false, state: "ok", bytes: 12 },
      open: false,
      reveal: true,
    },
    {
      name: "hand-set .exe inside active workspace gets Show only, no Open",
      directory: "/project",
      file: { set: true, path: "tool.exe", absolute: "/project/tool.exe", managed: false, state: "ok", bytes: 12 },
      open: false,
      reveal: true,
    },
    {
      name: "hand-set .md.sh inside active workspace gets Show only, no Open",
      directory: "/project",
      file: { set: true, path: "notes.md.sh", absolute: "/project/notes.md.sh", managed: false, state: "ok", bytes: 12 },
      open: false,
      reveal: true,
    },
    {
      name: "hand-set path with no extension gets Show only, no Open",
      directory: "/project",
      file: { set: true, path: "notes", absolute: "/project/notes", managed: false, state: "ok", bytes: 12 },
      open: false,
      reveal: true,
    },
    {
      name: "hand-set .md outside active workspace gets Show only, no Open",
      directory: "/project",
      file: { set: true, path: "~/notes/context.md", absolute: "/Users/tester/notes/context.md", managed: false, state: "ok", bytes: 12 },
      open: false,
      reveal: true,
    },
    {
      name: "relative absolute target gets neither Open nor Show",
      directory: "/project",
      file: { set: true, path: "notes/context.md", absolute: "notes/context.md", managed: false, state: "ok", bytes: 12 },
      open: false,
      reveal: false,
    },
    {
      name: "empty absolute target gets neither Open nor Show",
      directory: "/project",
      file: { set: true, path: "relative.md", absolute: "", managed: false, state: "unreadable" },
      open: false,
      reveal: false,
    },
  ]

  for (const item of cases) {
    const h = createContextHarness({ context: item.file, directory: item.directory })
    try {
      await h.openAdvanced()
      const row = h.contextRow()
      const openBtn = findButton(row, "Open file")
      const revealBtn = findButton(row, "Show in Finder")
      assert.equal(Boolean(openBtn), item.open, `${item.name}: Open file`)
      assert.equal(Boolean(revealBtn), item.reveal, `${item.name}: Show in Finder`)
      if (openBtn && item.file.set) {
        openBtn.props.onPress()
        assert.deepEqual(h.openedPaths, [item.file.absolute], `${item.name}: openPath arg`)
      }
    } finally {
      h.dispose()
    }
  }
})

test("workspace containment is not fooled by prefixes or dot segments", async () => {
  const cases: { name: string; platform?: string; directory: string; absolute: string; expectedOpen: boolean }[] = [
    { name: "sibling prefix /w vs /w2/x.md", directory: "/w", absolute: "/w2/x.md", expectedOpen: false },
    { name: "dot-dot escape /w/../x.md", directory: "/w", absolute: "/w/../x.md", expectedOpen: false },
    { name: "nested dot-dot escape /w/sub/../../x.md", directory: "/w", absolute: "/w/sub/../../x.md", expectedOpen: false },
    // Any ".." segment is refused before resolution: "sub" could be a symlink, and the OS would follow it.
    { name: "dot-dot staying inside /w/sub/../x.md gets no Open", directory: "/w", absolute: "/w/sub/../x.md", expectedOpen: false },
    { name: "symlinked directory then dot-dot /w/link/../x.md", directory: "/w", absolute: "/w/link/../x.md", expectedOpen: false },
    { name: "a..b is a plain name, not a dot-dot segment", directory: "/w", absolute: "/w/a..b/x.md", expectedOpen: true },
    { name: "POSIX backslash dot-dot /w/a\\..\\x.md", platform: "macos", directory: "/w", absolute: "/w/a\\..\\x.md", expectedOpen: false },
    { name: "Windows dot-dot after a folder C:\\w\\a\\..\\x.md", platform: "windows", directory: "c:\\w", absolute: "C:\\w\\a\\..\\x.md", expectedOpen: false },
    { name: "dot-dot in the directory /w/../w", directory: "/w/../w", absolute: "/w/x.md", expectedOpen: false },
    { name: "Windows dot-dot in the directory c:\\w\\..\\w", platform: "windows", directory: "c:\\w\\..\\w", absolute: "C:\\w\\x.md", expectedOpen: false },
    { name: "trailing separator on directory /w/", directory: "/w/", absolute: "/w/x.md", expectedOpen: true },
    { name: "exact directory path itself is not a file inside", directory: "/w", absolute: "/w", expectedOpen: false },
    { name: "POSIX case difference /w vs /W/x.md", platform: "macos", directory: "/w", absolute: "/W/x.md", expectedOpen: false },
    { name: "Windows case-insensitive drive and backslash C:\\W\\x.md in c:\\w", platform: "windows", directory: "c:\\w", absolute: "C:\\W\\x.md", expectedOpen: true },
    { name: "Windows trailing backslash in dir c:\\w\\", platform: "windows", directory: "c:\\w\\", absolute: "C:\\W\\sub\\x.md", expectedOpen: true },
    { name: "Windows sibling prefix c:\\w vs C:\\W2\\x.md", platform: "windows", directory: "c:\\w", absolute: "C:\\W2\\x.md", expectedOpen: false },
    { name: "Windows dot-dot escape C:\\W\\..\\x.md", platform: "windows", directory: "c:\\w", absolute: "C:\\W\\..\\x.md", expectedOpen: false },
    { name: "Windows bare slash root: dir /w gets no Open", platform: "windows", directory: "/w", absolute: "/w/x.md", expectedOpen: false },
    { name: "Windows bare slash root: dir / gets no Open", platform: "windows", directory: "/", absolute: "/x.md", expectedOpen: false },
    { name: "Windows bare backslash root: dir \\ gets no Open", platform: "windows", directory: "\\", absolute: "\\\\x.md", expectedOpen: false },
    { name: "Windows drive file under bare-root dir gets no Open", platform: "windows", directory: "/", absolute: "C:\\W\\x.md", expectedOpen: false },
    { name: "Kelvin sign K in a directory name is not ASCII k", platform: "windows", directory: "c:\\\u212Ae", absolute: "C:\\ke\\x.md", expectedOpen: false },
    { name: "ASCII case folding still matches c:\\ke vs C:\\KE", platform: "windows", directory: "c:\\ke", absolute: "C:\\KE\\x.md", expectedOpen: true },
    { name: "UNC file inside the share", platform: "windows", directory: "\\\\server\\share\\proj", absolute: "\\\\server\\share\\proj\\x.md", expectedOpen: true },
    { name: "UNC share root directory contains its files", platform: "windows", directory: "\\\\server\\share", absolute: "\\\\server\\share\\x.md", expectedOpen: true },
    { name: "UNC case-insensitive server and share", platform: "windows", directory: "\\\\SERVER\\Share\\proj", absolute: "\\\\server\\share\\PROJ\\x.md", expectedOpen: true },
    { name: "UNC trailing backslash on directory", platform: "windows", directory: "\\\\server\\share\\proj\\", absolute: "\\\\server\\share\\proj\\x.md", expectedOpen: true },
    { name: "UNC other share on the same server", platform: "windows", directory: "\\\\server\\share\\proj", absolute: "\\\\server\\share2\\proj\\x.md", expectedOpen: false },
    { name: "UNC sibling prefix proj2", platform: "windows", directory: "\\\\server\\share\\proj", absolute: "\\\\server\\share\\proj2\\x.md", expectedOpen: false },
    { name: "UNC dot-dot escape out of the share", platform: "windows", directory: "\\\\server\\share\\proj", absolute: "\\\\server\\share\\proj\\..\\..\\x.md", expectedOpen: false },
    { name: "UNC file on a drive-letter directory", platform: "windows", directory: "c:\\w", absolute: "\\\\server\\share\\w\\x.md", expectedOpen: false },
  ]

  for (const item of cases) {
    const h = createContextHarness({
      platform: item.platform,
      directory: item.directory,
      context: { set: true, path: item.absolute, absolute: item.absolute, managed: false, state: "ok", bytes: 10 },
    })
    try {
      await h.openAdvanced()
      const openBtn = findButton(h.contextRow(), "Open file")
      assert.equal(Boolean(openBtn), item.expectedOpen, item.name)
    } finally {
      h.dispose()
    }
  }
})

test("a .. segment removes Open but keeps Show", async () => {
  const h = createContextHarness({
    directory: "/w",
    context: { set: true, path: "/w/link/../x.md", absolute: "/w/link/../x.md", managed: false, state: "ok", bytes: 10 },
  })
  try {
    await h.openAdvanced()
    const row = h.contextRow()
    assert.equal(findButton(row, "Open file"), undefined)
    assert.ok(findButton(row, "Show in Finder"))
  } finally {
    h.dispose()
  }
})

test("the reveal button names Finder, File Explorer or Folder by platform", async () => {
  for (const [platform, label] of [
    ["macos", "Show in Finder"],
    ["windows", "Show in File Explorer"],
    ["linux", "Show in Folder"],
  ] as const) {
    const h = createContextHarness({ context: okConfigFile, platform })
    try {
      await h.openAdvanced()
      assert.ok(findButton(h.contextRow(), label), label)
    } finally {
      h.dispose()
    }
  }
})

test("remote server shows path and status only", async () => {
  const h = createContextHarness({
    remote: true,
    directory: "/project",
    context: {
      set: true,
      path: "notes/context.md",
      absolute: "/project/notes/context.md",
      managed: false,
      state: "ok",
      bytes: 1204,
    },
  })
  try {
    await h.openAdvanced()
    const row = h.contextRow()
    assert.match(collectRowTexts(row).join("\n"), /notes\/context\.md · 1,204 of 8,192 bytes/)
    assert.equal(findButton(row, "Open file"), undefined)
    assert.equal(findAllButtons(row).some(b => /^Show in /.test(b.props.text)), false)
    assert.ok(findButton(row, "Stop using"))
    assert.ok(findButton(row, "Check again"))
  } finally {
    h.dispose()
  }
})

test("an empty file says nothing is sent", async () => {
  const h = createContextHarness({ context: { ...okConfigFile, state: "empty", bytes: 0 } })
  try {
    await h.openAdvanced()
    const text = collectRowTexts(h.contextRow()).join("\n")
    assert.match(text, /Empty — nothing is sent until you add text\./)
    assert.match(text, /~\/\.config\/opencode\/predictions-context\.md/)
  } finally {
    h.dispose()
  }
})

test("an unusable file shows its reason with an icon", async () => {
  const cases = [
    { state: "too_large" as const, bytes: 9310, copy: "Too large: 9,310 of 8,192 bytes", reveal: true, open: true },
    { state: "invalid" as const, bytes: 50, copy: "Not UTF-8 text", reveal: true, open: true },
    // Not a regular file (the server reports symlinks this way): Show stays, Open never does.
    { state: "unreadable" as const, bytes: undefined, copy: "Cannot be read", reveal: true, open: false },
    { state: "missing" as const, bytes: undefined, copy: "Missing", reveal: false, open: false },
  ]
  for (const item of cases) {
    const h = createContextHarness({
      directory: "/project",
      context: {
        set: true,
        path: "notes/context.md",
        absolute: "/project/notes/context.md",
        managed: false,
        state: item.state,
        ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
      },
    })
    try {
      await h.openAdvanced()
      const row = h.contextRow()
      assert.ok(collectRowTexts(row).join("\n").includes(item.copy), item.copy)
      const icon = findNode(row, n => n.kind === "icon")
      assert.ok(icon, `${item.state} shows an icon`)
      assert.equal(Boolean(findButton(row, "Open file")), item.open, `${item.state} Open file`)
      assert.equal(Boolean(findButton(row, "Show in Finder")), item.reveal, `${item.state} Show in Finder`)
    } finally {
      h.dispose()
    }
  }
})

test("a missing managed file offers Create it again", async () => {
  const h = createContextHarness({
    context: {
      set: true,
      path: "~/.config/opencode/predictions-context.md",
      absolute: "/Users/tester/.config/opencode/predictions-context.md",
      managed: true,
      state: "missing",
    },
  })
  try {
    await h.openAdvanced()
    assert.equal(findButton(h.contextRow(), "Use predictions-context.md instead"), undefined)
    findButton(h.contextRow(), "Create it again")!.props.onPress()
    assert.match(collectRowTexts(h.contextRow()).join("\n"), /Save will use predictions-context\.md\. If it already exists, its current text will be sent with predictions\./)
    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "saved managed")
    assert.equal(h.saves[0].contextFile, "managed")
  } finally {
    h.dispose()
  }
})

test("a missing hand-set path offers Use predictions-context.md instead", async () => {
  const h = createContextHarness({
    context: {
      set: true,
      path: "~/notes/context.md",
      absolute: "/Users/tester/notes/context.md",
      managed: false,
      state: "missing",
    },
  })
  try {
    await h.openAdvanced()
    assert.equal(findButton(h.contextRow(), "Create it again"), undefined)
    findButton(h.contextRow(), "Use predictions-context.md instead")!.props.onPress()
    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 1, "saved managed")
    assert.equal(h.saves[0].contextFile, "managed")
  } finally {
    h.dispose()
  }
})

test("Check again refetches", async () => {
  const h = createContextHarness({ context: { set: false } })
  try {
    await h.openAdvanced()
    const before = h.contextReads
    h.setContext(okConfigFile)
    findButton(h.contextRow(), "Check again")!.props.onPress()
    await waitUntil(() => /1,204 of 8,192 bytes/.test(collectRowTexts(h.contextRow()).join("\n")), "refetched ok status")
    assert.equal(h.contextReads, before + 1)
  } finally {
    h.dispose()
  }
})

test("unavailable offers only Check again", async () => {
  const h = createContextHarness({ context: "unavailable" })
  try {
    await h.openAdvanced()
    const row = h.contextRow()
    assert.ok(collectRowTexts(row).join("\n").includes(contextFileText.unavailable))
    assert.deepEqual(findAllButtons(row).map(b => b.props.text), ["Check again"])
  } finally {
    h.dispose()
  }
})

test("an old server shows the manual sentence and no buttons", async () => {
  const h = createContextHarness({ context: "unsupported" })
  try {
    await h.openAdvanced()
    const row = h.contextRow()
    const text = collectRowTexts(row).join("\n")
    assert.ok(text.includes(setupText.contextFileManual))
    assert.ok(text.includes(contextFileText.unsupported))
    assert.equal(findAllButtons(row).length, 0)
  } finally {
    h.dispose()
  }
})

test("read-only keeps Show and Check again and disables staging", async () => {
  const hSet = createContextHarness({
    writable: false,
    directory: "/project",
    context: {
      set: true,
      path: "notes/context.md",
      absolute: "/project/notes/context.md",
      managed: false,
      state: "ok",
      bytes: 1204,
    },
  })
  try {
    await hSet.openAdvanced()
    const row = hSet.contextRow()
    assert.equal(findButton(row, "Stop using")!.props.disabled, true)
    assert.equal(Boolean(findButton(row, "Open file")!.props.disabled), false)
    assert.equal(Boolean(findButton(row, "Show in Finder")!.props.disabled), false)
    assert.equal(Boolean(findButton(row, "Check again")!.props.disabled), false)
  } finally {
    hSet.dispose()
  }

  const hUnset = createContextHarness({ writable: false, context: { set: false } })
  try {
    await hUnset.openAdvanced()
    const row = hUnset.contextRow()
    assert.equal(findButton(row, "Use a context file")!.props.disabled, true)
    assert.equal(Boolean(findButton(row, "Check again")!.props.disabled), false)
  } finally {
    hUnset.dispose()
  }
})

test("a failed open or reveal explains it", async () => {
  const hOpen = createContextHarness({
    directory: "/project",
    context: {
      set: true,
      path: "notes/context.md",
      absolute: "/project/notes/context.md",
      managed: false,
      state: "ok",
      bytes: 100,
    },
    openPathResult: false,
  })
  try {
    await hOpen.openAdvanced()
    findButton(hOpen.contextRow(), "Open file")!.props.onPress()
    assert.ok(collectAlerts(hOpen.contextRow()).includes(contextFileText.openFailed))
  } finally {
    hOpen.dispose()
  }

  let shouldSucceed = false
  const hReveal = createContextHarness({
    context: okConfigFile,
    revealResult: () => shouldSucceed,
  })
  try {
    await hReveal.openAdvanced()
    findButton(hReveal.contextRow(), "Show in Finder")!.props.onPress()
    assert.ok(collectAlerts(hReveal.contextRow()).includes(contextFileText.openFailed))

    shouldSucceed = true
    findButton(hReveal.contextRow(), "Show in Finder")!.props.onPress()
    assert.deepEqual(collectAlerts(hReveal.contextRow()), [])
  } finally {
    hReveal.dispose()
  }
})

test("a throwing reveal or openPath explains it as a failed open", async () => {
  const throws = () => {
    throw new Error("denied by the system")
  }
  const hOpen = createContextHarness({
    directory: "/project",
    context: { set: true, path: "notes/context.md", absolute: "/project/notes/context.md", managed: false, state: "ok", bytes: 100 },
    openPathResult: throws,
  })
  try {
    await hOpen.openAdvanced()
    findButton(hOpen.contextRow(), "Open file")!.props.onPress()
    assert.ok(collectAlerts(hOpen.contextRow()).includes(contextFileText.openFailed))
  } finally {
    hOpen.dispose()
  }

  const hReveal = createContextHarness({ context: okConfigFile, revealResult: throws })
  try {
    await hReveal.openAdvanced()
    findButton(hReveal.contextRow(), "Show in Finder")!.props.onPress()
    assert.ok(collectAlerts(hReveal.contextRow()).includes(contextFileText.openFailed))
  } finally {
    hReveal.dispose()
  }
})

test("staging buttons return focus to the context file row", async () => {
  const rowID = "predictions-advanced-context-file"
  const cases: { name: string; context: ContextReply; button: string }[] = [
    { name: "not set", context: { set: false }, button: "Use a context file" },
    { name: "set and ok", context: okConfigFile, button: "Stop using" },
    {
      name: "managed file missing",
      context: { set: true, path: "~/.config/opencode/predictions-context.md", absolute: "/Users/tester/.config/opencode/predictions-context.md", managed: true, state: "missing" },
      button: "Create it again",
    },
    {
      name: "hand-set file missing",
      context: { set: true, path: "~/notes/context.md", absolute: "/Users/tester/notes/context.md", managed: false, state: "missing" },
      button: "Use predictions-context.md instead",
    },
  ]
  for (const item of cases) {
    const h = createContextHarness({ context: item.context })
    try {
      await h.openAdvanced()
      assert.equal(findButton(h.contextRow(), item.button)!.props.focusReturn, rowID, `${item.name}: ${item.button}`)
    } finally {
      h.dispose()
    }
  }

  const hStaged = createContextHarness({ context: { set: false } })
  try {
    await hStaged.openAdvanced()
    findButton(hStaged.contextRow(), "Use a context file")!.props.onPress()
    assert.equal(findButton(hStaged.contextRow(), "Undo")!.props.focusReturn, rowID, "staged: Undo")
  } finally {
    hStaged.dispose()
  }
})

test("remote server with a managed file shows no Open or Show", async () => {
  const h = createContextHarness({ remote: true, context: okConfigFile })
  try {
    await h.openAdvanced()
    const row = h.contextRow()
    assert.equal(findButton(row, "Open file"), undefined)
    assert.equal(findAllButtons(row).some(b => /^Show in /.test(b.props.text)), false)
    assert.ok(findButton(row, "Stop using"))
  } finally {
    h.dispose()
  }
})

test("a press handler checks the action again before it runs", async () => {
  const h = createContextHarness({
    directory: "/project",
    context: { set: true, path: "notes/context.md", absolute: "/project/notes/context.md", managed: false, state: "ok", bytes: 100 },
  })
  try {
    await h.openAdvanced()
    const openPress = findButton(h.contextRow(), "Open file")!.props.onPress
    const showPress = findButton(h.contextRow(), "Show in Finder")!.props.onPress

    // The file is gone: the buttons from the last render are stale and their presses must do nothing.
    h.setContext({ set: true, path: "notes/context.md", absolute: "/project/notes/context.md", managed: false, state: "missing" })
    findButton(h.contextRow(), "Check again")!.props.onPress()
    await waitUntil(() => collectRowTexts(h.contextRow()).join("\n").includes("Missing"), "missing status shown")

    openPress()
    showPress()
    assert.deepEqual(h.openedPaths, [])
    assert.deepEqual(h.reveals, [])
  } finally {
    h.dispose()
  }
})

test("Save with a staged file waits while Check again runs", async () => {
  const h = createContextHarness({ context: { set: false } })
  try {
    await h.openAdvanced()
    findButton(h.contextRow(), "Use a context file")!.props.onPress()

    const gate = deferred<ContextReply>()
    h.setContext(() => gate.promise)
    findButton(h.contextRow(), "Check again")!.props.onPress()

    await findButton(h.render(), "Save changes")!.props.onPress()
    assert.equal(h.saves.length, 0, "no save dispatched while context check is running")
    const statusText = findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")
    assert.match(String(statusText?.props ?? ""), /Checking the context file…/)

    gate.resolve("unsupported")
    await waitUntil(
      () => collectRowTexts(h.contextRow()).join("\n").includes(contextFileText.unsupported),
      "unsupported status resolved",
    )
    assert.equal(h.saves.length, 0, "old server never receives staged context action")
    const statusAfter = findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")
    assert.equal(statusAfter, undefined, "checking message clears when check finishes")
  } finally {
    h.dispose()
  }
})

test("unsafe context file refusal stays visible and Check again then Save retries it", async () => {
  const h = createContextHarness({ saveKind: "unsafe_context_once", context: { set: false } })
  try {
    await h.openAdvanced()
    findButton(h.contextRow(), "Use a context file")!.props.onPress()
    await findButton(h.render(), "Save changes")!.props.onPress()

    await waitUntil(
      () => collectAlerts(h.contextRow()).some(msg => /is not safe to use: it is a link/.test(msg)),
      "refusal alert shown in context row",
    )
    const statusText = findNode(h.render(), n => n.kind === "text" && (n.children[0] as any)?.role === "status")
    assert.match(String(statusText?.props ?? ""), /is not safe to use: it is a link/)

    findButton(h.contextRow(), "Check again")!.props.onPress()
    await waitUntil(() => !findNode(h.contextRow(), n => n.kind === "loader"), "check again finished")
    assert.ok(collectAlerts(h.contextRow()).some(msg => /is not safe to use: it is a link/.test(msg)))
    assert.equal(findButton(h.render(), "Save changes")!.props.disabled, false)

    await findButton(h.render(), "Save changes")!.props.onPress()
    await waitUntil(() => h.saves.length === 2, "retry save sent")
    assert.equal(h.saves[1].contextFile, "managed")
    await waitUntil(
      () => /Empty — nothing is sent until you add text\./.test(collectRowTexts(h.contextRow()).join("\n")),
      "context status updated after retry",
    )
    assert.deepEqual(collectAlerts(h.contextRow()), [])
  } finally {
    h.dispose()
  }
})
