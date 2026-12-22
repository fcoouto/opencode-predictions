import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readFile } from "node:fs/promises"
import { parse } from "jsonc-parser"
import { resolve, join } from "node:path"
import { createFixture, isPredictionCall } from "./fixture.mjs"

for (const [automatic, acceptKey] of [[true, "tab"], [false, "right"]] as const) test(`real CLI PTY ${automatic ? "automatically" : "via Alt+Shift+P"} shows a ghost and ${acceptKey} edits without running a prompt`, { timeout: 80000 }, async () => {
  await using fixture = await createFixture(process.env.PREDICTIONS_PACKAGE, { automatic })
  const session = await fixture.api.session.create({ location: { directory: fixture.directory }, model: { providerID: "fixture", id: "model" } })
  await fixture.api.session.prompt({ sessionID: session.id, text: "Fix the assertion." })
  await fixture.api.session.wait({ sessionID: session.id })
  const initial = fixture.calls.filter(call => !isPredictionCall(call)).length
  const observation = join(fixture.root, "draft.json")
  const config = { ...fixture.config, plugins: [...fixture.config.plugins, { package: resolve("tests/host/observer") }] }
  const { stdout } = await promisify(execFile)("python3", [resolve("tests/host/terminal.py"), process.env.OPENCODE_BIN ?? "opencode", session.id, fixture.directory, observation], { env: { ...fixture.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), PREDICTIONS_OBSERVER: observation, PREDICTIONS_MANUAL_TEST: automatic ? "0" : "1", PREDICTIONS_ACCEPT_KEY: acceptKey }, timeout: 65000, maxBuffer: 1024 * 1024 })
  assert.deepEqual(JSON.parse(stdout), { acceptedDraft: "Run the targeted tests.", typedInputPreserved: true, rightMovedCursor: true })
  assert.equal(fixture.calls.filter(call => !isPredictionCall(call)).length, initial)
})

test("real CLI PTY exposes invalid settings and reopenable status without generation", { timeout: 80000 }, async () => {
  await using fixture = await createFixture(process.env.PREDICTIONS_PACKAGE, { models: 42 })
  const session = await fixture.api.session.create({ location: { directory: fixture.directory }, model: { providerID: "fixture", id: "model" } })
  const observation = join(fixture.root, "feedback.json")
  const config = { ...fixture.config, plugins: [...fixture.config.plugins, { package: resolve("tests/host/observer") }] }
  const { stdout } = await promisify(execFile)("python3", [resolve("tests/host/terminal.py"), process.env.OPENCODE_BIN ?? "opencode", session.id, fixture.directory, observation], { env: { ...fixture.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), PREDICTIONS_OBSERVER: observation, PREDICTIONS_FEEDBACK_TEST: "1" }, timeout: 65000, maxBuffer: 1024 * 1024 })
  assert.equal(JSON.parse(stdout).statusReopened, true)
  assert.equal(fixture.calls.length, 0)
})

test("real CLI PTY leaves communication unadopted and escalates only on the manual shortcut", { timeout: 80000 }, async () => {
  await using fixture = await createFixture(process.env.PREDICTIONS_PACKAGE, { models: ["fixture/model", "fixture/second"], escalation: "manual" }, { predictionOutputs: { model: '{"prompt":null}', second: '{"prompt":"Run the targeted tests."}' } })
  const session = await fixture.api.session.create({ location: { directory: fixture.directory }, model: { providerID: "fixture", id: "model" } })
  await fixture.api.session.prompt({ sessionID: session.id, text: "Fix the assertion." })
  await fixture.api.session.wait({ sessionID: session.id })
  const initial = fixture.calls.filter(call => !isPredictionCall(call)).length
  const observation = join(fixture.root, "escalation.json")
  const config = { ...fixture.config, plugins: [...fixture.config.plugins, { package: resolve("tests/host/observer") }] }
  const { stdout } = await promisify(execFile)("python3", [resolve("tests/host/terminal.py"), process.env.OPENCODE_BIN ?? "opencode", session.id, fixture.directory, observation], { env: { ...fixture.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), PREDICTIONS_OBSERVER: observation, PREDICTIONS_ESCALATION_TEST: "1" }, timeout: 65000, maxBuffer: 1024 * 1024 })
  assert.equal(JSON.parse(stdout).escalationValidated, true)
  assert.equal(fixture.calls.filter(isPredictionCall).length, 2)
  assert.equal(fixture.calls.filter(call => !isPredictionCall(call)).length, initial)
})

for (const outcome of ["success", "abstention", "error", "timeout", "typing", "fallback"]) test(`real CLI PTY compact alternative status and ${outcome} recovery`, { timeout: 80000 }, async () => {
  await using fixture = await createFixture(process.env.PREDICTIONS_PACKAGE, { models: [outcome === "fallback" ? ["fixture/model", "fixture/second", "fixture/third"] : ["fixture/model", "fixture/second"]], escalation: "manual", timeoutMs: outcome === "timeout" ? 1200 : 8000 }, {
    predictionOutputs: { model: '{"prompt":"Original prediction."}', second: outcome === "abstention" ? '{"prompt":null}' : '{"prompt":"Run the targeted tests."}', third: '{"prompt":"Run the targeted tests."}' },
    predictionDelayMs: { model: 600, second: 2500, third: 1500 }, predictionStatuses: outcome === "error" ? { second: 503 } : outcome === "fallback" ? { second: 401 } : {},
  })
  const session = await fixture.api.session.create({ location: { directory: fixture.directory }, model: { providerID: "fixture", id: "model" } })
  await fixture.api.session.prompt({ sessionID: session.id, text: "Fix the assertion." })
  await fixture.api.session.wait({ sessionID: session.id })
  const initial = fixture.calls.filter(call => !isPredictionCall(call)).length
  const observation = join(fixture.root, "alternative.json")
  const config = { ...fixture.config, plugins: [...fixture.config.plugins, { package: resolve("tests/host/observer") }] }
  const { stdout } = await promisify(execFile)("python3", [resolve("tests/host/terminal.py"), process.env.OPENCODE_BIN ?? "opencode", session.id, fixture.directory, observation], {
    env: { ...fixture.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_CLI_CONFIG_CONTENT: '{"animations":false}', PREDICTIONS_OBSERVER: observation, PREDICTIONS_ALTERNATIVE_OUTCOME: outcome }, timeout: 65000, maxBuffer: 1024 * 1024,
  })
  assert.equal(JSON.parse(stdout).compactValidated, true)
  const generated = fixture.calls.filter(isPredictionCall)
  assert.equal(generated[0].model, "model")
  if (outcome === "fallback") assert.deepEqual(generated.map(call => call.model), ["model", "second", "third"])
  else {
    assert.ok(generated.slice(1).every(call => call.model === "second"), "no eligible alternative remains after second")
    if (outcome !== "error") assert.equal(generated.length, 2)
  }
  assert.equal(fixture.calls.filter(call => !isPredictionCall(call)).length, initial)
})

for (const columns of [100, 56]) test(`real CLI PTY Ctrl+P opens Predictions Setup and saves at ${columns} columns without generating`, { timeout: 90000 }, async () => {
  await using fixture = await createFixture(process.env.PREDICTIONS_PACKAGE, { automatic: false, models: [["fixture/model"]] }, {}, { configSource: "global-jsonc", projectConfig: true })
  const session = await fixture.api.session.create({ location: { directory: fixture.directory }, model: { providerID: "fixture", id: "model" } })
  const observation = join(fixture.root, "setup.json")
  const config = { ...fixture.config, plugins: [...fixture.config.plugins, { package: resolve("tests/host/observer") }] }
  await fixture.writeConfig(config)
  const original = await readFile(fixture.configFile!)
  const { stdout } = await promisify(execFile)("python3", [resolve("tests/host/terminal.py"), process.env.OPENCODE_BIN ?? "opencode", session.id, fixture.directory, observation], {
    env: { ...fixture.env, PREDICTIONS_OBSERVER: observation, PREDICTIONS_SETUP_TEST: "1", PREDICTIONS_PTY_COLS: String(columns), PREDICTIONS_CAPTURE_DIR: resolve(".test-artifacts/setup-cli", String(columns)) },
    timeout: 80000, maxBuffer: 1024 * 1024,
  })
  assert.equal(JSON.parse(stdout).setupSaved, true)
  assert.match(await readFile(fixture.preferencesFile, "utf8"), /"enabled": false/)
  assert.deepEqual(await readFile(fixture.configFile!), original)
  assert.equal(fixture.calls.filter(isPredictionCall).length, 0, "setup and Save never generate")
})

test("real CLI PTY Predictions Setup configures all eight settings, reorders groups, saves and reopens", { timeout: 150000 }, async () => {
  await using fixture = await createFixture(process.env.PREDICTIONS_PACKAGE, { automatic: false, models: [["fixture/model"], ["nomatch/*"]] }, {}, { configSource: "global-jsonc", projectConfig: true })
  const session = await fixture.api.session.create({ location: { directory: fixture.directory }, model: { providerID: "fixture", id: "model" } })
  const observation = join(fixture.root, "setup-full.json")
  await fixture.writeConfig({ ...fixture.config, plugins: [...fixture.config.plugins, { package: resolve("tests/host/observer") }] })
  const original = await readFile(fixture.configFile!)
  const { stdout } = await promisify(execFile)("python3", [resolve("tests/host/terminal.py"), process.env.OPENCODE_BIN ?? "opencode", session.id, fixture.directory, observation], {
    env: { ...fixture.env, PREDICTIONS_OBSERVER: observation, PREDICTIONS_SETUP_FULL: "1", PREDICTIONS_CAPTURE_DIR: resolve(".test-artifacts/setup-cli/full") },
    timeout: 130000, maxBuffer: 1024 * 1024,
  })
  assert.equal(JSON.parse(stdout).fullSetup, true)
  const text = await readFile(fixture.configFile!, "utf8")
  assert.match(text, /Synthetic global fixture configuration/, "JSONC comments survive")
  const options = JSON.parse(await readFile(fixture.preferencesFile, "utf8")).settings
  assert.deepEqual(options.models, [["nomatch/*"], ["fixture/model"]], "group order is saved")
  assert.deepEqual({ enabled: options.enabled, automatic: options.automatic, escalation: options.escalation, timeoutMs: options.timeoutMs, contextTurns: options.contextTurns, includeGithubPRContext: options.includeGithubPRContext, debug: options.debug }, { enabled: false, automatic: true, escalation: "automatic", timeoutMs: 9000, contextTurns: 5, includeGithubPRContext: true, debug: true })
  assert.ok(parse(text).plugins.some((plugin: any) => typeof plugin === "object" && plugin.package === resolve("tests/host/observer")), "other plugins survive")
  assert.deepEqual(await readFile(fixture.configFile!), original)
  assert.equal(fixture.calls.filter(isPredictionCall).length, 0, "setup never generates")
})
