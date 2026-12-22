import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readdir, readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { dirname, resolve } from "node:path"
import { builtinModules } from "node:module"
import { runInNewContext } from "node:vm"

test("packed contents include working entries and exclude local data and install-time builds", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"))
  const { stdout } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"])
  const files = JSON.parse(stdout)[0].files.map(file => file.path)
  for (const path of [...Object.values(pkg.exports), pkg.bin["opencode-predictions-pilot"]]) assert.ok(files.includes(path.replace(/^\.\//, "")), path)
  assert.ok(files.includes("LICENSE") && files.includes("README.md"))
  assert.ok(pkg.keywords.includes("opencode-plugin"), "opencode.im discovers plugins by this keyword")
  assert.match(await readFile("README.md", "utf8"), new RegExp(`"${pkg.name}"`), "README shows the npm install entry")
  assert.ok(files.includes("assets/predictions-desktop.gif"), "README Desktop demo must ship with the package")
  assert.equal(files.some(path => /^(tests|src|node_modules|\.test-artifacts|\.env)(\/|$)/.test(path)), false)
  // npm also prepares Git dependencies when a "build" script exists, even with prebuilt bundles.
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepack", "build"]) assert.equal(pkg.scripts[hook], undefined)
  assert.equal(Object.values(pkg.dependencies).some(value => /git|github:|file:/.test(value)), false)
  for (const [entry, id] of [[".", "opencode-predictions"], ["./tui", "opencode-predictions.tui"]]) {
    const definition = (await import(pathToFileURL(resolve(pkg.exports[entry])).href)).default
    assert.equal(typeof definition.setup, "function")
    assert.equal(definition.id, id)
  }
  assert.equal(typeof (await import(pathToFileURL(resolve(pkg.exports["./rpc"])).href)).Predictions.methods.predict, "object")
})

test("desktop part is a Psychoscript manifest with one CommonJS file", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"))
  assert.equal(pkg.exports["."], "./dist/index.js")
  assert.equal(pkg.exports["./tui"], "./dist/tui.js")
  assert.equal(pkg.exports["./rpc"], "./dist/rpc.js")
  assert.equal(pkg.exports["./gui-experimental"], "./dist/gui/plugin.toml")

  const { stdout } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"])
  const files = JSON.parse(stdout)[0].files.map(file => file.path)
  assert.deepEqual(files.filter(path => path.startsWith("dist/gui/")).sort(), ["dist/gui/init.js", "dist/gui/plugin.toml"])
  assert.deepEqual((await readdir("dist/gui")).sort(), ["init.js", "plugin.toml"])

  const tomlText = await readFile("dist/gui/plugin.toml", "utf8")
  const lines = tomlText.split(/\r?\n/)
  assert.equal(lines[0], "#:schema ../../node_modules/opencode-gui-types/gui-experimental/plugin.schema.json")
  const manifest = {}
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const match = trimmed.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/)
    assert.ok(match, `unexpected TOML line: ${line}`)
    manifest[match[1]] = JSON.parse(match[2])
  }
  assert.equal(manifest.id, "opencode-predictions")
  assert.equal(manifest.name, "Predictions")
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.contract, "1.15", "lowest contract minor with every used API (highest Since note); see scripts/build.mjs")
  assert.deepEqual(manifest.capabilities, ["server-write"])
  assert.equal(typeof manifest.description, "string")
  assert.ok(manifest.description.length > 0)

  const schema = JSON.parse(await readFile("node_modules/opencode-gui-types/gui-experimental/plugin.schema.json", "utf8"))
  for (const key of schema.required) assert.ok(Object.hasOwn(manifest, key), `plugin.toml missing required key ${key}`)
  for (const [key, value] of Object.entries(manifest)) {
    const prop = schema.properties[key]
    assert.ok(prop, `plugin.toml has unknown key ${key}`)
    if (prop.type === "string") {
      assert.equal(typeof value, "string", `${key} must be string`)
      if (prop.pattern) assert.match(value, new RegExp(prop.pattern), `${key} must match schema pattern`)
      if (prop.enum) assert.ok(prop.enum.includes(value), `${key} must be in enum`)
    } else if (prop.type === "array") {
      assert.ok(Array.isArray(value), `${key} must be array`)
      if (prop.uniqueItems) assert.equal(new Set(value).size, value.length, `${key} items must be unique`)
      for (const item of value) {
        if (prop.items?.type) assert.equal(typeof item, prop.items.type)
        if (prop.items?.enum) assert.ok(prop.items.enum.includes(item), `${key} item ${item} must be in enum`)
        if (prop.items?.pattern) assert.match(item, new RegExp(prop.items.pattern))
      }
    } else {
      assert.fail(`${key} has schema type ${JSON.stringify(prop.type)}, which this test does not check; add a branch before relying on it`)
    }
  }

  const init = await readFile("dist/gui/init.js", "utf8")
  for (const forbidden of ["TextEncoder", "performance.now", "new URL(", "randomUUID", "structuredClone", "queueMicrotask", "node:", "createService", "buildPrompt", "appendGitHubContext", "Rpc.define", "Proxy", "Reflect", "WeakRef", "FinalizationRegistry", "Intl."]) {
    assert.equal(init.includes(forbidden), false, `dist/gui/init.js must not contain ${forbidden}`)
  }
  const shared = {
    "@opencode/plugin": { defineWindow: fn => ({ half: "window", fn }) },
    "@opencode/ui": {},
    "@rune/signal": {},
  }
  for (const match of init.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    assert.ok(Object.hasOwn(shared, match[1]), `dist/gui/init.js must not require ${match[1]}`)
  }
  const mod = { exports: {} }
  runInNewContext(init, {
    module: mod,
    exports: mod.exports,
    require(name) {
      assert.ok(Object.hasOwn(shared, name), `GUI attempted an unshared import: ${name}`)
      return shared[name]
    },
  })
  assert.equal(mod.exports.half, "window")
  assert.equal(typeof mod.exports.fn, "function")
})

test("init.js registers the prediction commands through a stub WindowContext", async () => {
  const init = await readFile("dist/gui/init.js", "utf8")
  const shared = {
    "@opencode/plugin": { defineWindow: fn => ({ half: "window", fn }) },
    "@opencode/ui": {
      col: (...args) => ({ kind: "col", args }),
      row: (...args) => ({ kind: "row", args }),
      text: (...args) => ({ kind: "text", args }),
      button: (...args) => ({ kind: "button", args }),
      dialogHeader: (...args) => ({ kind: "dialogHeader", args }),
    },
    "@rune/signal": {},
  }
  const mod = { exports: {} }
  runInNewContext(init, {
    // Psychoscript has none of these globals; hide them so the bundle can't depend on them.
    Proxy: undefined,
    Reflect: undefined,
    WeakRef: undefined,
    FinalizationRegistry: undefined,
    Intl: undefined,
    module: mod,
    exports: mod.exports,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    AbortSignal,
    require(name) {
      assert.ok(Object.hasOwn(shared, name), `GUI attempted an unshared import: ${name}`)
      return shared[name]
    },
  })

  const bindCheck = (name, methods) => {
    const owner = { __service: name }
    for (const [key, fn] of Object.entries(methods)) {
      if (typeof fn === "function") {
        owner[key] = function (...args) {
          assert.equal(this, owner, `${name}.${key} lost its this binding`)
          return fn.apply(this, args)
        }
      } else {
        owner[key] = fn
      }
    }
    return owner
  }
  const makeSignal = name => {
    const listeners = new Set()
    const signal = bindCheck(name, {
      Connect(fn) {
        listeners.add(fn)
        return bindCheck(`${name}.conn`, {
          Disconnect() {
            listeners.delete(fn)
          },
        })
      },
    })
    signal.__listeners = listeners
    return signal
  }

  const addedCommands = []
  const addedDialogs = []
  const addedSettingsPages = []
  const memories = new Map()
  const disposingSignal = makeSignal("Disposing")

  const Composer = bindCheck("Composer", {
    Active: () => true,
    Focused: () => true,
    Composing: () => false,
    Picker: () => null,
    Quotable: () => true,
    Directory: () => "/w",
    Text: () => "",
    InsertText: () => {},
    Focus: () => {},
    SetGhostText: () => {},
    ClearGhostText: () => {},
    TextChanged: makeSignal("Composer.TextChanged"),
    FocusChanged: makeSignal("Composer.FocusChanged"),
  })
  const Sessions = bindCheck("Sessions", {
    Routed: () => null,
    Changed: makeSignal("Sessions.Changed"),
    RoutedChanged: makeSignal("Sessions.RoutedChanged"),
  })
  const Servers = bindCheck("Servers", {
    List: () => [],
    Changed: makeSignal("Servers.Changed"),
  })
  const Server = bindCheck("Server", {
    RequestAsync: async () => ({ ok: false, status: 0, text: "" }),
    RpcAsync: async () => ({ ok: false, status: 0, text: "" }),
    OnEvent: prefix => makeSignal(`Server.OnEvent(${prefix})`),
  })
  const Dialog = bindCheck("Dialog", {
    AnyOpen: () => false,
    ConfirmAsync: async () => false,
    AlertAsync: async () => {},
    SelectAsync: async () => null,
    Open: () => {},
    Close: () => {},
  })
  const Menu = bindCheck("Menu", { OpenAsync: async () => null })
  const Toast = bindCheck("Toast", {
    Show: () => bindCheck("ToastHandle", { Dismiss: () => {} }),
  })
  const Layout = bindCheck("Layout", {
    OpenSettings: () => {},
    Focus: () => {},
  })
  const Commands = bindCheck("Commands", { Keybind: () => null })
  const System = bindCheck("System", {
    RandomId: () => "stub-id",
    Reveal: () => {},
    OpenPath: () => true,
  })
  const App = bindCheck("App", {
    Version: "2.6.0",
    Platform: "macos",
    Announce: () => {},
    ReducedMotion: () => false,
  })
  const Store = bindCheck("Store", {
    Memory(name, initial) {
      if (!memories.has(name)) memories.set(name, initial)
      return bindCheck(`StoreValue(${name})`, {
        Get: () => memories.get(name),
        Set(value) {
          memories.set(name, value)
        },
      })
    },
  })

  const ctx = bindCheck("WindowContext", {
    services: { Composer, Sessions, Servers, Server, Dialog, Menu, Toast, Layout, Commands, System, App, Store },
    CreateSignal() {
      let version = 0
      return bindCheck("ScriptSignal", {
        Fire() {
          version += 1
        },
        Version: () => version,
      })
    },
    CreateEditor(initial = "") {
      let text = initial
      return bindCheck("Editor", {
        Text: () => text,
        SetText(next) {
          text = next
        },
        Changed: makeSignal("Editor.Changed"),
      })
    },
    AddCommand(spec) {
      addedCommands.push(spec)
    },
    AddDialog(spec) {
      addedDialogs.push(spec)
    },
    AddSettingsPage(spec) {
      addedSettingsPages.push(spec)
    },
    Disposing: disposingSignal,
  })

  assert.doesNotThrow(() => mod.exports.fn(ctx))
  try {
    assert.deepEqual(
      addedCommands.map(command => command.id).sort(),
      ["accept", "accept-right", "request", "request-shortcut", "setup", "status"],
    )
    assert.equal(addedCommands.find(command => command.id === "accept-right").bind, "right")
    assert.deepEqual(
      addedDialogs.map(dialog => dialog.id).sort(),
      ["prediction-status", "predictions-pattern"],
    )
    assert.deepEqual(
      addedSettingsPages.map(page => page.id),
      ["predictions"],
    )
  } finally {
    for (const fn of [...disposingSignal.__listeners]) fn("reload")
  }
})

test("packed setup surface: selected-server Save, no local bridge, writer only in the server bundle", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8"))
  const rpc = (await import(pathToFileURL(resolve(pkg.exports["./rpc"])).href)).Predictions
  assert.deepEqual(Object.keys(rpc.methods).sort(), ["contextFileStatus", "predict", "previewSettings", "saveSettings", "settingsV2", "status"], "only the selected-server settings contract is public")
  const gui = await readFile("dist/gui/init.js", "utf8")
  const server = await readFile(pkg.exports["."], "utf8")
  const tui = await readFile(pkg.exports["./tui"], "utf8")
  // Clients may name predictions.json in help text, but only the server constructs the write paths.
  assert.ok(server.includes("predictions.json"))
  assert.match(server, /new URL\("\.\.\/dist\/predictions-verifier\.exe", import\.meta\.url\)/)
  assert.doesNotMatch(server, /powershell\.exe|Add-Type -ReferencedAssemblies/)
  for (const client of [gui, tui]) assert.doesNotMatch(client, /predictions-verifier\.exe/)
  for (const marker of [".predictions.tmp-", ".backup", "node:fs/promises"]) {
    assert.ok(server.includes(marker), `server bundle owns ${marker}`)
    assert.equal(gui.includes(marker), false, `GUI bundle must not contain ${marker}`)
    assert.equal(tui.includes(marker), false, `CLI bundle must not contain ${marker}`)
  }
  for (const marker of [".predictions-backup", ".predictions-setup.lock", "createConfigStore", "editSetting", "createStandaloneSetupOrigin", "createDesktopSetupOrigin", "localAuthority", "node:net"]) {
    for (const [entry, code] of [["server", server], ["GUI", gui], ["CLI", tui]]) assert.equal(code.includes(marker), false, `${entry} must not retain ${marker}`)
  }
  // Walk every local import, including parent-relative and dynamic imports.
  const seen = new Set(), pending = ["src/gui.ts"]
  // Every import specifier counts: static, side-effect, dynamic and require, across lines, with single or double quotes.
  const builtin = new Set([...builtinModules, ...builtinModules.map(name => "node:" + name)])
  const specifiers = source => [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g)].map(match => match[1])
  while (pending.length) {
    const file = pending.pop()
    if (seen.has(file)) continue
    seen.add(file)
    const source = await readFile(file, "utf8")
    for (const specifier of specifiers(source)) assert.equal(builtin.has(specifier) || specifier.startsWith("node:"), false, `${file} runs in the window and must not import ${specifier}`)
    for (const local of specifiers(source).filter(name => name.startsWith("."))) pending.push(resolve(dirname(file), local))
  }
  for (const file of ["src/gui.ts", "src/setup-gui.ts", "src/setup-gui-api.ts", "src/setup.ts"]) assert.ok(seen.has(file) || seen.has(resolve(file)), `${file} is part of the window graph`)
  assert.equal(seen.has(resolve("src/preferences-store.ts")), false, "the window never owns the preference writer")
  assert.match(tui, /predictions\.setup/, "the CLI setup command ships")
})
