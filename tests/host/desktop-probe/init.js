// Desktop v2.6 host-contract probe for opencode-predictions (Task 1). Not built, not shipped.
// Every line it logs starts with "[probe]" so it is easy to find in the plugin console.
const plugin = require("@opencode/plugin")

module.exports = plugin.defineWindow(ctx => {
  const { Composer, Sessions, Server, Commands, System, Toast } = ctx.services
  const rpcID = "fcoouto.predictions"
  // Stable builds have no plugin console, so the probe keeps its own log for "Probe: copy log".
  const lines = []
  const asText = value => typeof value === "string" ? value : JSON.stringify(value)
  const log = (...args) => {
    const line = "[probe] " + new Date(System.Now()).toISOString() + " " + args.map(asText).join(" ")
    lines.push(line)
    if (lines.length > 500) lines.splice(0, lines.length - 500)
    console.log(line)
  }
  const done = title => Toast.Show({ title, duration: 3 })
  const show = response => response && JSON.stringify({ ok: response.ok, status: response.status, json: response.json, text: (response.text || "").slice(0, 400), error: response.error })
  const target = () => {
    const session = Sessions.Routed()
    return session ? { server: session.serverId, directory: session.directory, session } : { server: "local", directory: Composer.Directory(), session: undefined }
  }
  // The server accepts a predict only for the session's real completion stamp (`time.idle`), read over REST.
  const completionOf = async (session, server, directory) => {
    for (const path of ["/api/session/" + session.id, "/session/" + session.id]) {
      const response = await Server.RequestAsync("GET", path, undefined, { server, directory })
      const body = response.json && (response.json.time ? response.json : response.json.data || response.json.output || response.json)
      log("session info", path, response.status, body && JSON.stringify({ keys: Object.keys(body), time: body.time, outcome: body.outcome }))
      if (response.ok && body && body.time) return body.time.idle || body.time.updated || 0
    }
    return 0
  }
  const predictInput = async (session, server, directory, requestID) => ({ sessionID: session.id, completion: await completionOf(session, server, directory), requestID, manual: true })

  let sessionChanges = 0
  log("loaded", { id: ctx.id, contract: ctx.contract })

  // Check 2: Tab reaches an editable command while the composer has focus; false passes it through.
  ctx.AddCommand({
    id: "tab-probe", title: "Probe: Tab", bind: "tab", editable: true, hidden: true,
    run: () => {
      const text = Composer.Text()
      log("tab", { text, focused: Composer.Focused() })
      if (text !== "probe") return false
      Composer.InsertText(" ok")
    },
  })

  // RPC bodies (success and unknown method) and the keybind string format.
  ctx.AddCommand({
    id: "rpc-probe", title: "Probe: RPC bodies", group: "Probe",
    run: async () => {
      const { server, directory } = target()
      log("rpc target", { server, directory })
      log("rpc status", show(await Server.RpcAsync(rpcID, "status", {}, { server, directory })))
      log("rpc nope", show(await Server.RpcAsync(rpcID, "nope", {}, { server, directory })))
      log("rpc bad input", show(await Server.RpcAsync(rpcID, "status", { extra: 1 }, { server, directory })))
      log("keybind", JSON.stringify(Commands.Keybind("opencode-predictions.tab-probe")))
      done("Probe: RPC bodies done")
    },
  })

  ctx.AddCommand({
    id: "copy-log", title: "Probe: copy log", group: "Probe",
    run: () => {
      log("copy", { lines: lines.length + 1, sessionChanges })
      System.CopyText(lines.join("\n"))
      done("Probe: copied " + lines.length + " log lines")
    },
  })

  // Check 3: an uncancelled predict, so a progress event can arrive.
  ctx.AddCommand({
    id: "predict-probe", title: "Probe: predict (uncancelled)", group: "Probe",
    run: async () => {
      const { server, directory, session } = target()
      if (!session) return log("predict: open a session first")
      const input = await predictInput(session, server, directory, "probe-" + Date.now())
      const started = Date.now()
      const response = await Server.RpcAsync(rpcID, "predict", input, { server, directory, timeout: 60 })
      log("predict", Date.now() - started, "ms", show(response))
      done("Probe: predict done")
    },
  })

  // Check 4: task.cancel on a spawned RpcAsync aborts the request.
  ctx.AddCommand({
    id: "cancel-probe", title: "Probe: predict cancelled after 50 ms", group: "Probe",
    run: async () => {
      const { server, directory, session } = target()
      if (!session) return log("cancel: open a session first")
      const requestID = "probe-cancel-" + Date.now()
      const input = await predictInput(session, server, directory, requestID)
      let settled = false
      const handle = task.spawn(async () => {
        try {
          const response = await Server.RpcAsync(rpcID, "predict", input, { server, directory, timeout: 60 })
          settled = true
          log("cancel: request still completed", show(response))
        } catch (error) {
          settled = true
          log("cancel: request threw", String(error))
        } finally {
          log("cancel: finally ran")
        }
      })
      task.delay(0.05, () => { task.cancel(handle); log("cancel: cancelled", { requestID, settledBefore: settled }) })
      task.delay(5, () => { log("cancel: 5 s later", { settled }); done("Probe: cancel check done") })
    },
  })

  // Check 3 and 5: events keep arriving (also after a long idle).
  Server.OnEvent("rpc.", { server: "*" }).Connect(event => log("event", event.type, event.serverId, JSON.stringify(event.data).slice(0, 300)))
  Sessions.Changed.Connect(() => { sessionChanges += 1; if (sessionChanges % 10 === 1) log("sessions changed", sessionChanges, new Date().toISOString()) })
})
