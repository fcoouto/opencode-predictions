"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/gui.ts
var gui_exports = {};
__export(gui_exports, {
  createHost: () => createHost,
  default: () => gui_default
});
module.exports = __toCommonJS(gui_exports);
var import_plugin = __toESM(require("@opencode/plugin"), 1);

// src/adapters/desktop-rpc.ts
var rpcID = "fcoouto.predictions";
var progressEventType = `rpc.${rpcID}.progress`;
var RpcError = class extends Error {
  type;
  data;
  constructor(type, message, data) {
    super(message);
    this.name = "RpcError";
    this.type = type;
    if (data !== void 0) this.data = data;
  }
};
async function callRpc(host, method, input, options) {
  if (options.signal.aborted) throw options.signal.reason;
  const requestOptions = {
    server: options.server,
    directory: options.directory,
    ...options.timeoutSeconds !== void 0 ? { timeout: options.timeoutSeconds } : {}
  };
  let response;
  try {
    response = await host.run(() => host.server.rpc(rpcID, method, input, requestOptions), options.signal);
  } catch (error) {
    if (options.signal.aborted) throw options.signal.reason;
    if (error instanceof RpcError) throw error;
    throw new RpcError("rpc.unavailable", error instanceof Error ? error.message : String(error));
  }
  if (options.signal.aborted) throw options.signal.reason;
  if (response.ok && response.json && typeof response.json === "object" && "output" in response.json) {
    return response.json.output;
  }
  if (!response.ok && response.status !== 0 && response.json && typeof response.json === "object" && typeof response.json.type === "string") {
    const message = typeof response.json.message === "string" ? response.json.message : response.error || response.text || response.json.type;
    throw new RpcError(response.json.type, message, response.json.data);
  }
  throw new RpcError("rpc.unavailable", response.error || response.text || `RPC failed with status ${response.status}`);
}
function onProgress(host, server, fn) {
  return host.server.onEvent(progressEventType, server, (event) => {
    if (event.type !== progressEventType || event.serverId !== server) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (typeof data.requestID !== "string" || typeof data.sessionID !== "string" || typeof data.message !== "string") return;
    fn({
      requestID: data.requestID,
      sessionID: data.sessionID,
      message: data.message,
      ...data.notice !== void 0 ? { notice: data.notice } : {},
      ...typeof data.modelName === "string" ? { modelName: data.modelName } : {}
    });
  });
}

// src/adapters/desktop-session.ts
var defaultLocationPath = "/api/location";
var sessionPath = (id) => `/api/session/${encodeURIComponent(id)}`;
var sessionInboxPath = (id) => `/api/session/${encodeURIComponent(id)}/inbox`;
var sessionFormPath = (id) => `/api/session/${encodeURIComponent(id)}/form`;
var sessionPermissionPath = (id) => `/api/session/${encodeURIComponent(id)}/permission`;
var messagesPageLimit = 20;
var sessionMessagesPath = (id) => `/api/session/${encodeURIComponent(id)}/message?limit=${messagesPageLimit}&order=desc`;
var configUpdatedEvent = "config.updated";
var pluginUpdatedEvent = "plugin.updated";
var queueEventPrefix = "session.inbox.";
var queueEvents = /* @__PURE__ */ new Set([
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed"
]);
var permissionEventPrefix = "permission.";
var permissionEvents = /* @__PURE__ */ new Set([
  "permission.asked",
  "permission.replied"
]);
var formEventPrefix = "form.";
var formEvents = /* @__PURE__ */ new Set([
  "form.created",
  "form.replied",
  "form.cancelled"
]);
var maxCacheEntries = 32;
function setBounded(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxCacheEntries) map.delete(map.keys().next().value);
}
function unwrapData(res) {
  if (!res.ok || res.json === void 0 || res.json === null) return void 0;
  if (typeof res.json === "object" && "data" in res.json && res.json.data !== void 0) return res.json.data;
  return res.json;
}
function unwrapList(res) {
  const data = unwrapData(res);
  return Array.isArray(data) ? data : void 0;
}
function asPositiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
function isCompletedAssistantReply(messages) {
  const newest = messages.find((item) => {
    if (!item || typeof item !== "object") return false;
    const msg = item;
    return msg.type === "user" || msg.type === "assistant" || msg.type === "compaction" && msg.status !== "failed";
  });
  if (!newest || newest.type !== "assistant") return false;
  if (newest.time?.completed === void 0 || newest.time.completed === null) return false;
  if (newest.finish === "tool-calls") return false;
  if (!Array.isArray(newest.content)) return false;
  return newest.content.some((part) => {
    if (!part || typeof part !== "object") return false;
    const record = part;
    return record.type === "text" && typeof record.text === "string" && record.text.trim().length > 0;
  });
}
function sessionCacheKey(session) {
  return JSON.stringify([session.serverId, session.directory, session.id, session.version, session.messagesVersion]);
}
function isBaseEligible(session) {
  return !!session && !session.parentId && session.status === "idle" && !!session.id && !!session.serverId && !!session.directory;
}
function eventSessionId(data) {
  if (!data || typeof data !== "object") return void 0;
  const record = data;
  if (typeof record.sessionID === "string") return record.sessionID;
  if (record.form && typeof record.form === "object" && typeof record.form.sessionID === "string") return record.form.sessionID;
  return void 0;
}
function createSessionState(host) {
  let disposed = false;
  let sessionGeneration = 0;
  let messageGeneration = 0;
  let locationGeneration = 0;
  let subscribedServer;
  let eventOffs = [];
  let defaultLocationServer;
  let defaultLocation;
  let defaultLocationLoading = false;
  const sessionCache = /* @__PURE__ */ new Map();
  const messageCache = /* @__PURE__ */ new Map();
  const invalidateListeners = /* @__PURE__ */ new Set();
  const localServer = () => host.servers.list().find((server) => server.isLocal);
  const isLocalServer = (serverId) => host.servers.list().some((server) => server.key === serverId && server.isLocal);
  const targetServerKey = () => host.sessions.routed()?.serverId ?? localServer()?.key;
  const fireInvalidate = (reason) => {
    if (disposed) return;
    for (const fn of [...invalidateListeners]) fn(reason);
  };
  const clearEventSubscriptions = () => {
    for (const off2 of eventOffs) off2();
    eventOffs = [];
    subscribedServer = void 0;
  };
  const syncDefaultLocation = () => {
    if (disposed) return;
    const local = localServer();
    if (!local) {
      defaultLocationServer = void 0;
      defaultLocation = void 0;
      defaultLocationLoading = false;
      locationGeneration += 1;
      return;
    }
    if (local.key !== defaultLocationServer) {
      defaultLocationServer = local.key;
      defaultLocation = void 0;
      defaultLocationLoading = false;
      locationGeneration += 1;
    }
    if (host.sessions.routed() || defaultLocation !== void 0 || defaultLocationLoading) return;
    const serverKey = local.key;
    const generation = ++locationGeneration;
    defaultLocationLoading = true;
    void (async () => {
      let directory;
      try {
        const res = await host.server.request("GET", defaultLocationPath, void 0, { server: serverKey });
        const data = unwrapData(res);
        if (data && typeof data === "object" && typeof data.directory === "string") {
          const candidate = data.directory;
          if (candidate.length > 0) directory = candidate;
        }
      } catch {
        directory = void 0;
      }
      if (disposed || generation !== locationGeneration || defaultLocationServer !== serverKey) return;
      defaultLocationLoading = false;
      if (!directory || directory === defaultLocation) return;
      defaultLocation = directory;
      if (!host.sessions.routed()) fireInvalidate("location");
    })();
  };
  const ensureSessionState = (session, forceRefresh = false) => {
    if (disposed || !isBaseEligible(session)) return void 0;
    const key = sessionCacheKey(session);
    if (forceRefresh) sessionCache.delete(key);
    const existing = sessionCache.get(key);
    if (existing) return existing;
    const generation = ++sessionGeneration;
    const entry = { status: "loading", generation };
    setBounded(sessionCache, key, entry);
    const options = { server: session.serverId, directory: session.directory };
    void (async () => {
      try {
        const [infoRes, inboxRes, formRes, permRes] = await Promise.all([
          host.server.request("GET", sessionPath(session.id), void 0, options),
          host.server.request("GET", sessionInboxPath(session.id), void 0, options),
          host.server.request("GET", sessionFormPath(session.id), void 0, options),
          host.server.request("GET", sessionPermissionPath(session.id), void 0, options)
        ]);
        if (disposed || sessionCache.get(key) !== entry || entry.generation !== generation) return;
        const info = unwrapData(infoRes);
        const inbox = unwrapList(inboxRes);
        const forms = unwrapList(formRes);
        const permissions = unwrapList(permRes);
        if (!info || typeof info !== "object" || !inbox || !forms || !permissions) {
          entry.status = "error";
          return;
        }
        const record = info;
        if (record.id !== void 0 && record.id !== session.id) {
          entry.status = "error";
          return;
        }
        if (record.location && typeof record.location === "object" && typeof record.location.directory === "string" && record.location.directory !== session.directory) {
          entry.status = "ineligible";
          return;
        }
        if (record.parentID || record.outcome === "interrupted") {
          entry.status = "ineligible";
          return;
        }
        const idle = asPositiveNumber(record.time?.idle);
        const updated = asPositiveNumber(record.time?.updated);
        const busy = asPositiveNumber(record.time?.busy);
        const completion = idle ?? updated;
        if (!completion || busy !== void 0 && (busy > completion || !idle)) {
          entry.status = "ineligible";
          return;
        }
        if (inbox.length > 0 || forms.length > 0 || permissions.length > 0) {
          entry.status = "ineligible";
          return;
        }
        entry.status = "ready";
        entry.completion = completion;
        entry.automaticEligible = !!idle;
      } catch {
        if (disposed || sessionCache.get(key) !== entry || entry.generation !== generation) return;
        entry.status = "error";
      }
    })();
    return entry;
  };
  const refreshForEvent = (event) => {
    if (disposed || event.serverId !== targetServerKey()) return;
    const routed = host.sessions.routed();
    if (!routed) return;
    const targetSessionId = eventSessionId(event.data);
    if (targetSessionId !== void 0 && targetSessionId !== routed.id) return;
    sessionCache.delete(sessionCacheKey(routed));
    ensureSessionState(routed, true);
  };
  const syncEventSubscriptions = () => {
    if (disposed) return;
    const server = targetServerKey();
    if (server === subscribedServer) return;
    clearEventSubscriptions();
    subscribedServer = server;
    if (!server) return;
    const onInvalidateEvent = (expectedType) => (event) => {
      if (disposed || event.type !== expectedType || event.serverId !== targetServerKey()) return;
      fireInvalidate(expectedType);
    };
    eventOffs = [
      host.server.onEvent(configUpdatedEvent, server, onInvalidateEvent(configUpdatedEvent)),
      host.server.onEvent(pluginUpdatedEvent, server, onInvalidateEvent(pluginUpdatedEvent)),
      host.server.onEvent(queueEventPrefix, server, (event) => {
        if (queueEvents.has(event.type)) refreshForEvent(event);
      }),
      host.server.onEvent(permissionEventPrefix, server, (event) => {
        if (permissionEvents.has(event.type)) refreshForEvent(event);
      }),
      host.server.onEvent(formEventPrefix, server, (event) => {
        if (formEvents.has(event.type)) refreshForEvent(event);
      })
    ];
  };
  const target = () => {
    if (disposed) return void 0;
    const routed = host.sessions.routed();
    if (routed) {
      if (!routed.serverId || !routed.directory) return void 0;
      return { server: routed.serverId, directory: routed.directory, local: isLocalServer(routed.serverId) };
    }
    const local = localServer();
    if (!local || local.key !== defaultLocationServer || !defaultLocation) return void 0;
    return { server: local.key, directory: defaultLocation, local: true };
  };
  const hostOffs = [
    host.sessions.onChanged((session) => {
      if (disposed) return;
      const routed = host.sessions.routed();
      if (routed && routed.id === session.id) ensureSessionState(routed);
    }),
    host.sessions.onRouted(() => {
      if (disposed) return;
      syncEventSubscriptions();
      const routed = host.sessions.routed();
      if (routed) ensureSessionState(routed);
      else syncDefaultLocation();
      fireInvalidate("routed");
    }),
    host.servers.onChanged(() => {
      if (disposed) return;
      syncEventSubscriptions();
      syncDefaultLocation();
      fireInvalidate("servers");
    })
  ];
  syncEventSubscriptions();
  const initialSession = host.sessions.routed();
  if (initialSession) ensureSessionState(initialSession);
  else syncDefaultLocation();
  return {
    state(draft, eligible) {
      if (disposed) return void 0;
      const routed = host.sessions.routed();
      if (!isBaseEligible(routed)) return void 0;
      const entry = ensureSessionState(routed);
      if (!entry || entry.status !== "ready" || entry.completion === void 0) return void 0;
      return {
        key: `${routed.serverId}/${routed.directory}/${entry.completion}`,
        sessionID: routed.id,
        completion: entry.completion,
        eligible,
        draft,
        automaticEligible: entry.automaticEligible
      };
    },
    scope() {
      const current = target();
      return current ? JSON.stringify([current.server, current.directory]) : void 0;
    },
    target,
    replyCompleted() {
      if (disposed) return false;
      const routed = host.sessions.routed();
      if (!isBaseEligible(routed)) return false;
      const key = sessionCacheKey(routed);
      const existing = messageCache.get(key);
      if (existing) return existing.status === "ready" ? existing.completed : false;
      const generation = ++messageGeneration;
      const entry = { status: "loading", completed: false, generation };
      setBounded(messageCache, key, entry);
      void (async () => {
        try {
          const res = await host.server.request("GET", sessionMessagesPath(routed.id), void 0, {
            server: routed.serverId,
            directory: routed.directory
          });
          if (disposed || messageCache.get(key) !== entry || entry.generation !== generation) return;
          const messages = unwrapList(res);
          if (!messages) {
            entry.status = "error";
            entry.completed = false;
            return;
          }
          entry.status = "ready";
          entry.completed = isCompletedAssistantReply(messages);
        } catch {
          if (disposed || messageCache.get(key) !== entry || entry.generation !== generation) return;
          entry.status = "error";
          entry.completed = false;
        }
      })();
      return false;
    },
    onInvalidate(fn) {
      if (disposed) return () => {
      };
      invalidateListeners.add(fn);
      return () => {
        invalidateListeners.delete(fn);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearEventSubscriptions();
      for (const off2 of hostOffs) off2();
      sessionCache.clear();
      messageCache.clear();
      invalidateListeners.clear();
    }
  };
}

// src/controller.ts
var terminalMeter = { prefix: "\uFFFB", frames: ["\u25B0\u25B1\u25B1", "\u25B1\u25B0\u25B1", "\u25B1\u25B1\u25B0"] };
var desktopMeter = { prefix: "", frames: ["\u26AB\uFE0E\u26AA\uFE0E\u26AA\uFE0E", "\u26AA\uFE0E\u26AB\uFE0E\u26AA\uFE0E", "\u26AA\uFE0E\u26AA\uFE0E\u26AB\uFE0E"] };
function communicationText(value, reducedMotion = false, shortcut = "Alt+Shift+P", meter = terminalMeter) {
  if (!value.activity) return value.message && value.offer ? `${value.message}
${shortcut}: try [${value.offer.name}].` : value.message;
  const indicator = reducedMotion ? "\u2026" : meter.frames[Math.floor(Date.now() / 200) % meter.frames.length];
  return meter.prefix + indicator + (value.activity.kind === "alternative" ? " " + value.activity.name : "");
}
function createController(io) {
  let current = { eligible: false, draft: "" };
  let pending;
  let staged;
  let modelName2;
  let transient;
  let timer;
  const results = /* @__PURE__ */ new Map();
  let visible = false;
  let disposed = false;
  const attempted = /* @__PURE__ */ new Set();
  const remember = (key) => {
    attempted.add(key);
    if (attempted.size > 128) {
      const oldest = attempted.values().next().value;
      attempted.delete(oldest);
      results.delete(oldest);
    }
  };
  const paint = () => {
    const result = !disposed && !current.draft && current.key ? results.get(current.key) : void 0;
    const activity = pending && modelName2 ? { kind: "alternative", name: modelName2 } : staged ?? (pending ? result?.communication?.offer ? { kind: "alternative", name: result.communication.offer.name } : { kind: "initial" } : void 0);
    const message = transient && transient.key === current.key ? transient.message : void 0;
    visible = io.paint(current.eligible && !activity && !message ? result?.text : void 0);
    io.communicate?.(!current.draft && !disposed ? activity ? { ...result?.communication, message: "", activity, pending: true } : message ? { message } : result?.communication : void 0);
  };
  const clearTransient = () => {
    clearTimeout(timer);
    timer = void 0;
    transient = void 0;
  };
  const clear = () => {
    pending?.abort();
    pending = void 0;
    staged = void 0;
    modelName2 = void 0;
    clearTransient();
    visible = false;
    io.paint(void 0);
    io.communicate?.(void 0);
  };
  const exhausted = () => {
    if (!current.key) return;
    clearTransient();
    transient = { key: current.key, message: "No alternatives available." };
    timer = setTimeout(() => {
      transient = void 0;
      timer = void 0;
      paint();
    }, 5e3);
    paint();
  };
  return {
    update(snapshot) {
      if (disposed) return;
      if (snapshot.key !== current.key || snapshot.draft) clear();
      current = snapshot;
      if (snapshot.key && snapshot.draft) {
        remember(snapshot.key);
        const result = results.get(snapshot.key);
        if (result?.text || result?.authority) result.communication = void 0;
        else results.delete(snapshot.key);
      }
      paint();
    },
    async request(manual = false, expectedOffer, continuation = false) {
      const key = current.key;
      if (disposed || !key || !current.eligible || current.draft || pending || !manual && attempted.has(key)) return;
      const communication = results.get(key)?.communication;
      if (manual && expectedOffer !== void 0 && (communication?.offer?.token ?? null) !== expectedOffer) return;
      if (manual && communication && !communication.offer && expectedOffer !== null) {
        staged = void 0;
        exhausted();
        return;
      }
      const escalation = manual ? communication?.offer?.token ?? (continuation && results.get(key)?.authority ? "refresh" : void 0) : void 0;
      const refreshing = manual && !!communication && !communication.offer;
      let noAlternatives = false;
      remember(key);
      const request = new AbortController();
      pending = request;
      clearTransient();
      paint();
      try {
        const reply = await io.predict(request.signal, escalation);
        if (!disposed && !request.signal.aborted && current.key === key && !current.draft) {
          const text = reply.text || results.get(key)?.text;
          const next = reply.communication ?? (reply.escalation ? { message: "", offer: reply.escalation } : !reply.text && communication ? { message: text ? "" : "No suggestion." } : void 0);
          const authority = !!reply.text || ["no_suggestion", "escalation_refreshed"].includes(reply.reason ?? "") || results.get(key)?.authority;
          results.set(key, { text, communication: next, authority });
          noAlternatives = refreshing && reply.reason === "escalation_refreshed" && !next?.offer;
        }
      } catch {
        if (!request.signal.aborted && current.key === key) {
          const result = results.get(key);
          if (result?.communication) result.communication = { message: result.text ? "" : "Prediction failed." };
        }
      } finally {
        if (pending === request) {
          pending = void 0;
          staged = void 0;
          modelName2 = void 0;
          if (noAlternatives) exhausted();
          else paint();
        }
      }
    },
    accept() {
      const result = current.key ? results.get(current.key) : void 0;
      if (disposed || pending || staged || !visible || !current.eligible || current.draft || !result?.text) return false;
      clear();
      result.communication = void 0;
      const inserted = io.insert(result.text);
      if (!inserted) paint();
      return inserted;
    },
    stage(activity) {
      staged = activity;
      paint();
    },
    progress(name) {
      if (pending && !pending.signal.aborted) {
        modelName2 = name;
        paint();
      }
    },
    preview() {
      return current.key ? results.get(current.key)?.text : void 0;
    },
    invalidate() {
      clear();
      results.clear();
      attempted.clear();
    },
    dispose() {
      disposed = true;
      clear();
      results.clear();
      attempted.clear();
    }
  };
}

// src/adapters/desktop.ts
var keyGlyphNames = {
  "\u2325": "Option",
  "\u21E7": "Shift",
  "\u2303": "Control",
  "\u2318": "Command"
};
function formatKeybind(raw) {
  const trimmed = raw?.trim();
  if (!trimmed) return void 0;
  const parts = trimmed.split(/\s*\+\s*(?=.)|\s+/).flatMap((chunk) => chunk.split(/([⌥⇧⌃⌘])/)).filter(Boolean).map((token) => keyGlyphNames[token] ?? (/^\p{Ll}$/u.test(token) ? token.toUpperCase() : token));
  return parts.length > 0 ? parts.join(" + ") : void 0;
}
function createDesktopAdapter(host) {
  const shortcut = host.system.platform === "macos" || host.system.platform === "darwin" ? "Option+Shift+P" : "Alt+Shift+P";
  let shown;
  let lastAnnounced;
  let disposed = false;
  const announce = (message) => {
    if (disposed || lastAnnounced === message) return;
    lastAnnounced = message;
    host.app.announce(message);
  };
  const clear = () => {
    if (shown) {
      const kind = shown.kind === "status" ? "hint" : shown.kind;
      shown = void 0;
      host.composer.ghost(void 0, kind);
    }
    lastAnnounced = void 0;
  };
  const eligible = () => !disposed && host.composer.active() && host.composer.focused() && !host.composer.composing() && !host.composer.pickerOpen() && !host.dialogs.anyOpen() && host.composer.quotable() && host.composer.text() === "";
  const offs = [
    host.composer.onText(() => {
      if (disposed) return;
      const prev = shown;
      clear();
      if (prev && prev.kind !== "hint") announce("Prediction dismissed.");
    }),
    host.composer.onFocus((focused) => {
      if (disposed) return;
      if (!focused) clear();
    }),
    host.sessions.onRouted(() => {
      if (disposed) return;
      clear();
    })
  ];
  return {
    eligible,
    read: () => host.composer.text(),
    paint(text) {
      if (disposed) return false;
      if (!text) {
        if (shown?.kind === "suggestion") clear();
        return false;
      }
      if (!eligible()) {
        clear();
        return false;
      }
      const draft = host.composer.text();
      if (shown?.kind === "suggestion" && shown.text === text && shown.draft === draft) return true;
      shown = { kind: "suggestion", text, draft };
      host.composer.ghost(text, "suggestion");
      announce("Prediction ready.");
      return true;
    },
    hint(keys) {
      if (disposed) return;
      const formatted = formatKeybind(keys);
      const text = formatted ? `${formatted} for a Prediction.` : void 0;
      if (!text) {
        if (shown?.kind === "hint") clear();
        return;
      }
      if (!eligible()) {
        clear();
        return;
      }
      if (shown && shown.kind !== "hint") return;
      if (shown?.kind === "hint" && shown.text === text) return;
      shown = { kind: "hint", text };
      host.composer.ghost(text, "hint");
      announce(text);
    },
    communicate(value) {
      if (disposed) return;
      const text = value && communicationText(value, host.system.reducedMotion(), shortcut, desktopMeter);
      if (!text) {
        if (shown?.kind === "status") {
          clear();
          announce("Prediction finished.");
        }
        return;
      }
      if (!eligible()) {
        clear();
        return;
      }
      const label = value.activity ? value.activity.kind === "alternative" ? `Requesting prediction from ${value.activity.name}.` : "Requesting prediction." : text;
      if (shown?.kind === "status" && shown.text === text && shown.label === label) return;
      shown = { kind: "status", text, label };
      host.composer.ghost(text, "hint");
      announce(label);
    },
    canAccept() {
      return !disposed && shown?.kind === "suggestion" && shown.draft === host.composer.text() && eligible();
    },
    insert(text) {
      if (!eligible()) return false;
      clear();
      host.composer.insertText(text);
      host.composer.focus();
      return true;
    },
    dispose() {
      if (disposed) return;
      clear();
      disposed = true;
      for (const off2 of offs) off2();
    }
  };
}

// src/abort.ts
async function abortable(work, signal) {
  signal.throwIfAborted();
  let onAbort = () => {
  };
  try {
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// src/log.ts
var prefix = "[opencode-predictions]";
function log(show, message) {
  show(message.startsWith(prefix) ? message : `${prefix} ${message}`);
}

// package.json
var package_default = { version: "0.6.0" };

// src/feedback.ts
var pluginVersion = package_default.version;
var feedbackRevision = 1;
var configurationNotice = (notice) => ["models_required", "invalid_options"].includes(notice.code);
function reasonNotice(reason) {
  if (!reason || ["cancelled", "stale", "escalation_refreshed"].includes(reason)) return;
  const info = {
    disabled: ["Predictions are turned off", "Enable predictions in Predictions Setup."],
    no_suggestion: ["No suggestion for this response", "Continue typing your next prompt."],
    escalation_unavailable: ["This second opinion is no longer available", "The prediction context or available models changed. Request a fresh prediction."],
    context_unavailable: ["Prediction unavailable for this response.", "Continue typing your next prompt."],
    composer_unavailable: ["The prompt is not ready for a prediction", "Clear the prompt and close menus or pending input, then request a prediction."],
    location_unavailable: ["No prediction location selected", "Open a project or session, then open Prediction status and preview again."]
  };
  if (info[reason]) return { code: reason, severity: "info", title: info[reason][0], message: info[reason][1] };
  if (reason === "models_required") return { code: reason, severity: "error", title: "Predictions need a model", message: "Open Predictions Setup to choose a model.", persistent: true };
  if (reason === "model_unavailable") return { code: reason, severity: "error", title: "No prediction models match", message: "Check the provider, model pattern, and requested variant in Prediction status and preview. No model was called.", persistent: true };
  if (reason === "context_file_unavailable") return { code: reason, severity: "error", title: "Prediction context file could not be read", message: "Check contextFile in predictions.json and ensure the file is readable on the OpenCode server, then request a prediction again. No model was called." };
  if (reason === "context_file_too_large") return { code: reason, severity: "error", title: "Prediction context file is too large", message: "Reduce the contextFile contents to at most 8192 UTF-8 bytes, then request a prediction again. No model was called." };
  if (reason === "context_file_invalid") return { code: reason, severity: "error", title: "Prediction context file is not valid text", message: "Save contextFile as UTF-8 text without binary control characters, then request a prediction again. No model was called." };
  if (reason === "wrong_location") return { code: reason, severity: "error", title: "Prediction location changed", message: "Open the intended project and request a prediction again." };
  if (reason === "timeout") return { code: reason, severity: "error", title: "Prediction timed out", message: "The prediction did not finish within the configured timeout. Check model availability in Prediction status and preview before requesting again." };
  return { code: "service_unavailable", severity: "error", title: "Prediction service unavailable", message: "Predictions could not complete. Check the OpenCode service connection, then request a prediction again. Open Prediction status and preview for details." };
}
function statusNotice(status) {
  if (status.reason === "no_models_eligible") {
    const candidates = status.candidates ?? [];
    const retryAt = candidates.filter((model) => model.state === "cooling" && Number.isFinite(model.retryAt)).map((model) => model.retryAt);
    const causes = [...new Set(candidates.map((model) => model.reason).filter(Boolean))].slice(0, 3).join(" ");
    const recovery = retryAt.length ? `Earliest retry eligibility: ${new Date(Math.min(...retryAt)).toISOString()}. A new prediction request can try again afterward.` : "Check your provider connection, model access, and configuration. Blocked models remain blocked until the server plugin reloads.";
    return { code: "models_unavailable", severity: "error", title: retryAt.length ? "Prediction models are temporarily paused" : "Prediction models are blocked", message: [causes, recovery].filter(Boolean).join(" "), persistent: !retryAt.length };
  }
  if (status.reason && status.reason !== "disabled") {
    if (["models_required", "model_unavailable", "service_unavailable"].includes(status.reason)) return reasonNotice(status.reason);
    const validation = /^(Plugin options|enabled|automatic|debug|includeGithubPRContext|escalation|timeoutMs|contextTurns|contextFile|models|each models group) must /.test(status.reason) ? status.reason : "The service rejected these settings.";
    return { code: "invalid_options", severity: "error", title: "Prediction settings are invalid", message: `${validation}. Open Predictions Setup or correct predictions.json on the server.`, persistent: true };
  }
  if (status.warnings.length) return { code: "options_warning", severity: "warning", title: "Some prediction settings were ignored", message: `${status.warnings.join(". ")}. Check predictions.json on the server.` };
}
function formatStatus(status, details) {
  const notice = status?.reason === "disabled" ? reasonNotice("disabled") : details.currentNotice ?? (status && (statusNotice(status) ?? (!status.enabled ? reasonNotice("disabled") : void 0)));
  const lines = ["Prediction status snapshot \u2014 reopen to refresh.", "", `State: ${notice?.title ?? (status ? "Ready" : "Unavailable")}`];
  if (notice) lines.push(notice.message);
  if (status) {
    lines.push("", `Mode: ${status.automatic ? "Automatic" : "Manual only"}`, `Models: ${status.models ?? "Not configured"}`);
    if (status.contextFile) lines.push(`Context file: ${status.contextFile}`);
    lines.push(`Prediction escalation: ${status.escalation === "automatic" ? "Automatic \u2014 at most one abstention-triggered transition; errors continue through untried models and may consume paid provider quota." : status.escalation === "manual" ? "Manual \u2014 Alt+Shift+P tries an untried model using its provider's quota; errors fall back automatically." : "Off"}`);
    const groups = status.groups ?? (status.candidates ? [{ selectors: status.models ?? "", candidates: status.candidates }] : []);
    for (const [index, group] of groups.entries()) {
      lines.push(`Group ${index + 1}: ${group.selectors}`);
      if (!group.candidates.length) lines.push("  No matching models.");
      for (const model of group.candidates) lines.push(`  ${model.providerID}/${model.id}${model.variant ? "#" + model.variant : ""}: ${model.state}${model.reason ? " \u2014 " + model.reason : ""}${model.retryAt ? " Eligible after " + new Date(model.retryAt).toISOString() : ""}`);
    }
    if (status.warnings.length) lines.push("", "Settings warnings:", ...status.warnings);
  }
  if (details.lastNotice) {
    lines.push("", `Last failure: ${details.lastNotice.title}`);
    if (details.lastNotice.message !== notice?.message) lines.push(details.lastNotice.message);
  }
  if (details.suggestion) lines.push("", "Current suggestion:", details.suggestion);
  const technical = [
    `Service plugin: ${status?.pluginVersion ?? "unknown (legacy metadata)"}`,
    `Service feedback revision: ${status?.feedbackRevision ?? "unknown (legacy metadata)"}`,
    `Last outcome: ${status?.lastOutcome ?? "None"}`,
    `Last latency: ${status?.lastLatencyMs === void 0 ? "Unknown" : status.lastLatencyMs + " ms"}`,
    `Timeout: ${status?.timeoutMs ?? "Unknown"} ms`,
    `Context turns: ${status?.contextTurns ?? "Unknown"}`,
    `GitHub PR context: ${status?.includeGithubPRContext ?? false}`,
    `Debug: ${status?.debug ?? "Unknown"}`,
    ...Object.entries(details.diagnostics ?? {}).map(([key, value]) => `${key}: ${String(value)}`)
  ];
  if (status && status.feedbackRevision !== feedbackRevision) technical.push("Feedback capabilities differ or are unknown. Check the installed client and server plugin versions to confirm compatibility.");
  return { summary: lines.join("\n"), details: technical.join("\n") };
}

// src/options.ts
var defaultTimeoutMs = 3e4;
function parseOptions(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, reason: "Plugin options must be an object", warnings: [] };
  const raw = input;
  const fields = ["enabled", "models", "contextFile", "includeGithubPRContext", "timeoutMs", "contextTurns", "automatic", "debug", "escalation"];
  const warnings = Object.keys(raw).filter((key) => !fields.includes(key)).map((key) => `Unknown option ignored: ${key}`);
  const invalid = (reason) => ({ ok: false, reason, warnings });
  const contextFile = raw.contextFile;
  if (contextFile !== void 0 && (typeof contextFile !== "string" || !/^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(contextFile) || /[\x00-\x1F\x7F-\x9F]/u.test(contextFile))) return invalid("contextFile must be an absolute path or start with ~/");
  for (const name of ["enabled", "automatic", "debug", "includeGithubPRContext"]) {
    if (raw[name] !== void 0 && typeof raw[name] !== "boolean") return invalid(`${name} must be a boolean`);
  }
  const timeoutMs = raw.timeoutMs ?? defaultTimeoutMs;
  const escalation = raw.escalation === void 0 ? "manual" : raw.escalation;
  if (escalation !== "off" && escalation !== "manual" && escalation !== "automatic") return invalid('escalation must be "off", "manual", or "automatic"');
  const contextTurns = raw.contextTurns ?? 3;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) return invalid("timeoutMs must be a positive integer within the timer limit");
  if (typeof contextTurns !== "number" || !Number.isInteger(contextTurns) || contextTurns < 1 || contextTurns > 5) return invalid("contextTurns must be an integer from 1 to 5");
  const models = [];
  if (raw.models !== void 0) {
    const groups = typeof raw.models === "string" ? [raw.models] : raw.models;
    if (!Array.isArray(groups) || !groups.length) return invalid("models must be selector text or a nonempty array of selector groups");
    for (const group of groups) {
      const selectors = typeof group === "string" ? [group] : group;
      if (!Array.isArray(selectors) || !selectors.length || selectors.some((selector) => typeof selector !== "string")) return invalid("each models group must be selector text or a nonempty array of selector text");
      const text = selectors.join(", ");
      for (const entry of text.split(",")) {
        const [selector, variant, extra] = entry.trim().split("#");
        const slash = selector.indexOf("/");
        if (slash <= 0 || !selector.slice(slash + 1).trim() || /\s/.test(selector.slice(0, slash)) || variant === "" || variant !== void 0 && /\s/.test(variant) || extra !== void 0) return invalid("models must contain provider/model-pattern selectors with optional #variant");
      }
      models.push(text.trim());
    }
  }
  return { ok: true, value: { enabled: raw.enabled ?? true, ...raw.models === void 0 ? {} : { models }, ...contextFile === void 0 ? {} : { contextFile }, includeGithubPRContext: raw.includeGithubPRContext ?? false, timeoutMs, contextTurns, automatic: raw.automatic ?? true, debug: raw.debug ?? false, escalation }, warnings };
}

// src/client.ts
var pollMs = 2e3;
var bootGraceMs = 3e3;
var bootRetryMs = 250;
function startClient(host) {
  const suppressed = new Set(host.memory?.[0].suppressed);
  const versions = /* @__PURE__ */ new Map();
  let lastCompletion;
  if (host.memory?.[0].mounted && host.memory[0].current) suppressed.add(host.memory[0].current);
  host.memory?.[1]((draft) => {
    draft.mounted = true;
    draft.suppressed = [...suppressed];
  });
  const completionKey = () => {
    const location = host.scope(), state = host.state();
    return location && state ? JSON.stringify([location, state.key]) : void 0;
  };
  const suppress = () => {
    const key = completionKey() ?? lastCompletion;
    if (!key) return;
    suppressed.add(key);
    if (suppressed.size > 128) suppressed.delete(suppressed.values().next().value);
    host.memory?.[1]((draft) => {
      draft.suppressed = [...suppressed];
    });
  };
  const locations = /* @__PURE__ */ new Map();
  let scope;
  let current;
  let cache;
  let checked = -Infinity;
  let epoch = 0;
  let loading;
  let disposed = false;
  let manual;
  let requestingManual = false;
  let communication;
  let predicting;
  const activePrediction = () => predicting && !predicting.signal.aborted && predicting.scope === scope && predicting.epoch === epoch ? predicting : void 0;
  const fingerprint = (notice) => JSON.stringify([notice.code, notice.severity, notice.title, notice.message, !!notice.persistent]);
  const record = () => locations.get(scope);
  const activeNotice = () => {
    const value = scope && locations.get(scope);
    return value ? value.health?.severity === "error" ? value.health : value.requestFailure ?? value.health : void 0;
  };
  const announce = (notice, explicit = false) => {
    if (disposed) return;
    const value = scope ? record() : void 0;
    if (value && notice.severity === "error") value.lastNotice = notice;
    if (!explicit && value?.announced === fingerprint(notice)) return;
    if (notice.severity !== "info" && value) {
      host.clearNotice?.();
      value.announced = fingerprint(notice);
    }
    host.show(notice);
  };
  const health = (notice, recoveredModels = false) => {
    const value = record();
    const previous = value.health;
    value.health = notice;
    if (previous && notice?.code !== previous.code && value.requestFailure?.code === previous.code || recoveredModels && value.requestFailure?.code === "models_unavailable") {
      value.requestFailure = void 0;
      value.announced = void 0;
      host.clearNotice?.();
    }
    if (!activeNotice()) {
      value.announced = void 0;
      host.clearNotice?.();
    } else if (!manual && !activePrediction()?.explicit) announce(activeNotice());
  };
  const sync = () => {
    const next = host.scope();
    if (next !== scope) {
      lastCompletion = void 0;
      loading?.abort.abort();
      loading = void 0;
      cache = void 0;
      checked = -Infinity;
      epoch++;
      manual = void 0;
      host.clearNotice?.();
      controller.update({ eligible: false, draft: "" });
      scope = next;
      if (scope && !locations.has(scope)) {
        locations.set(scope, {});
        if (locations.size > 32) locations.delete(locations.keys().next().value);
      }
    }
    current = host.state();
    if (current) {
      lastCompletion = completionKey();
      if (host.memory && host.memory[0].current !== lastCompletion) host.memory[1]((draft) => {
        draft.current = lastCompletion;
      });
    }
    if (manual && (manual.key && manual.key !== current?.key || manual.draft !== (current?.draft ?? "") || manual.epoch !== epoch)) manual = void 0;
  };
  const controller = createController({
    paint: host.paint,
    insert: host.insert,
    communicate: (value) => {
      communication = value;
      const key = current?.key;
      const location = scope;
      const generation = epoch;
      host.communicate?.(value, () => {
        if (disposed || generation !== epoch || host.scope() !== location || host.state()?.key !== key || host.state()?.draft || !value?.offer || communication?.offer?.token !== value.offer.token || communication.pending) return;
        request();
      });
    },
    predict: async (signal, escalation) => {
      const state = current;
      const location = scope;
      const generation = epoch;
      const version = cache?.version;
      const explicit = requestingManual;
      let final;
      const modern = cache?.feedbackRevision === feedbackRevision;
      const debug = !!cache?.debug;
      const legacyProgress = [];
      const progress = (message) => log((text) => host.show({ code: "progress", severity: "info", title: "Prompt predictions", message: text }), message);
      const live = () => !disposed && !signal.aborted && epoch === generation && host.scope() === location && host.state()?.key === state.key && !host.state()?.draft;
      const flight = { signal, scope: location, epoch: generation, explicit };
      const deadline = new AbortController();
      let timer;
      const renew = () => {
        clearTimeout(timer);
        timer = setTimeout(() => deadline.abort(), (cache?.timeoutMs ?? defaultTimeoutMs) * 2);
      };
      renew();
      const requestSignal = AbortSignal.any([signal, deadline.signal]);
      predicting = flight;
      try {
        let reply;
        try {
          reply = await abortable(() => host.predict(state, host.randomID(), requestSignal, (message, notice2, modelName2) => {
            if (predicting !== flight || !live() || requestSignal.aborted) return;
            if (modelName2) {
              renew();
              controller.progress(modelName2);
              return;
            }
            if (notice2) {
              final = notice2;
              return;
            }
            if (modern) progress(message);
            else if (debug) {
              legacyProgress.push(message);
              if (legacyProgress.length > 32) legacyProgress.shift();
            }
          }, explicit, escalation), requestSignal);
        } catch {
          const reason = deadline.signal.aborted && !signal.aborted ? "timeout" : "service_unavailable";
          reply = { reason, notice: reasonNotice(reason) };
        }
        if (!live()) {
          if (!signal.aborted) {
            const latest = host.state();
            if (host.scope() === location && latest?.key === state.key && latest.draft) controller.update({ key: JSON.stringify([location, state.key, version]), eligible: false, draft: latest.draft });
            else {
              sync();
              controller.update({ eligible: false, draft: "" });
            }
          }
          return { reason: "stale" };
        }
        if (reply.text || reply.reason === "no_suggestion") {
          record().requestFailure = void 0;
          record().announced = record().health ? fingerprint(record().health) : void 0;
          if (!record().health) host.clearNotice?.();
        }
        const notice = reply.notice ?? final ?? reasonNotice(reply.reason);
        for (const message of notice?.severity === "error" ? legacyProgress.slice(0, -1) : legacyProgress) progress(message);
        if (notice && notice.severity !== "info") {
          record().requestFailure = notice;
          announce(notice, explicit);
        } else if (notice && explicit && !(["no_suggestion", "escalation_refreshed"].includes(reply.reason ?? "") && cache?.escalation && cache.escalation !== "off" && host.communicate)) announce(notice, true);
        if (cache?.escalation && cache.escalation !== "off") {
          const refreshed = reply.reason === "escalation_refreshed" || escalation === "refresh";
          const abstained = reply.reason === "no_suggestion" && !refreshed;
          const message = reply.text || controller.preview() || refreshed || ["stale", "cancelled"].includes(reply.reason ?? "") ? "" : abstained ? reply.modelName ? `[${reply.modelName}] provided no prediction.` : "No prediction." : notice ? `${notice.title}
${["generation_failed", "context_unavailable"].includes(reply.reason ?? "") ? notice.message : "Open Prediction status and preview for recovery."}` : "";
          return { ...reply, communication: { message, offer: reply.text || abstained || refreshed ? reply.escalation : void 0 } };
        }
        return reply;
      } finally {
        clearTimeout(timer);
        if (predicting === flight) predicting = void 0;
      }
    }
  });
  const load = () => {
    if (!scope || disposed) return Promise.resolve();
    if (loading) return loading.done;
    const location = scope;
    const generation = epoch;
    const inspectedFailure = record().requestFailure;
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(cache?.timeoutMs ?? defaultTimeoutMs);
    const signal = AbortSignal.any([abort.signal, deadline]);
    const live = () => !disposed && !abort.signal.aborted && epoch === generation && host.scope() === location;
    const request2 = { abort, done: Promise.resolve() };
    loading = request2;
    const done = (async () => {
      try {
        const value = await abortable(() => host.status(signal), signal);
        if (live()) {
          if (versions.has(location) && versions.get(location) !== value.version) {
            suppress();
            manual = void 0;
            controller.invalidate();
          }
          versions.set(location, value.version);
          cache = value;
          checked = Date.now();
          record().reached = true;
          const recoveredModels = record().requestFailure === inspectedFailure && !!value.candidates?.some((model) => model.state === "ready");
          health(statusNotice(value), recoveredModels);
        }
      } catch {
        if (live()) {
          checked = Date.now();
          if (deadline.aborted) {
            manual = void 0;
            controller.stage(void 0);
            health(reasonNotice("timeout"));
          } else {
            cache = void 0;
            const value = record();
            value.bootStarted ??= Date.now();
            if (!value.reached && Date.now() - value.bootStarted < bootGraceMs) checked = Date.now() - pollMs + bootRetryMs;
            else health(reasonNotice("service_unavailable"));
          }
        }
      } finally {
        if (loading?.abort === abort) loading = void 0;
        if (live()) tick();
      }
    })();
    request2.done = done;
    return done;
  };
  const tick = () => {
    if (disposed) return;
    sync();
    if (scope && !loading && Date.now() - checked >= pollMs) void load();
    if (manual?.fromShortcut && (current?.draft || cache?.enabled === false)) manual = void 0;
    const available = !!cache?.enabled && !cache.reason;
    controller.update({ key: current && cache ? JSON.stringify([scope, current.key, cache.version]) : void 0, eligible: !!current?.eligible && !!cache?.enabled, draft: current?.draft ?? "" });
    controller.stage(manual?.activity);
    if (manual && !loading) {
      const action = manual;
      manual = void 0;
      if (action.version && action.version !== cache?.version) {
        controller.stage(void 0);
        return;
      }
      const issue = record().health?.severity === "error" ? record().health : !cache ? reasonNotice("service_unavailable") : !cache.enabled ? reasonNotice("disabled") : !current ? reasonNotice("context_unavailable") : current.draft || !current.eligible ? reasonNotice("composer_unavailable") : void 0;
      if (issue) {
        controller.stage(void 0);
        announce(issue, true);
        return;
      }
      if (activePrediction()) {
        controller.stage(void 0);
        return;
      }
      requestingManual = true;
      void controller.request(true, action.escalation ?? null, !!cache?.escalation && cache.escalation !== "off");
      requestingManual = false;
    } else if (!manual && available && current?.eligible && current.automaticEligible !== false && !current.draft && cache?.automatic && !suppressed.has(completionKey())) void controller.request();
    host.hint?.(available && cache?.automatic === false && !!current?.eligible && !current.draft && !manual && !activePrediction());
  };
  const request = (fromShortcut = false) => {
    if (disposed) return;
    sync();
    if (manual || activePrediction()) return;
    if (!scope) {
      announce(reasonNotice("location_unavailable"), true);
      return;
    }
    const offer = communication?.offer;
    manual = { scope, key: host.state()?.key, fromShortcut, draft: host.state()?.draft ?? "", epoch, version: cache?.version, escalation: offer?.token, activity: offer ? { kind: "alternative", name: offer.name } : { kind: "initial" } };
    controller.stage(manual.activity);
    host.focus();
    tick();
  };
  const interval = setInterval(tick, 100);
  tick();
  return {
    accept() {
      tick();
      return controller.accept();
    },
    request,
    requestFromShortcut() {
      tick();
      if (!current?.eligible || current.draft || cache?.enabled === false) return false;
      request(true);
    },
    async status() {
      if (disposed) return;
      sync();
      const location = scope;
      const generation = epoch;
      if (scope) await load();
      if (disposed || epoch !== generation || host.scope() !== location) return;
      const value = scope ? record() : void 0;
      await host.openStatus(formatStatus(cache, { currentNotice: activeNotice() ?? (!scope ? reasonNotice("location_unavailable") : void 0), lastNotice: value?.lastNotice, suggestion: controller.preview(), diagnostics: host.diagnostics?.() }));
    },
    invalidate(options) {
      if (disposed) return;
      if (options?.suppressAutomatic) suppress();
      epoch++;
      manual = void 0;
      loading?.abort.abort();
      loading = void 0;
      cache = void 0;
      checked = -Infinity;
      if (options?.suppressAutomatic) controller.invalidate();
      else controller.update({ eligible: false, draft: "" });
      tick();
    },
    dispose() {
      suppress();
      disposed = true;
      clearInterval(interval);
      loading?.abort.abort();
      controller.dispose();
      host.hint?.(false);
      host.clearNotice?.();
    }
  };
}

// node_modules/jsonc-parser/lib/esm/impl/scanner.js
var CharacterCodes;
(function(CharacterCodes2) {
  CharacterCodes2[CharacterCodes2["lineFeed"] = 10] = "lineFeed";
  CharacterCodes2[CharacterCodes2["carriageReturn"] = 13] = "carriageReturn";
  CharacterCodes2[CharacterCodes2["space"] = 32] = "space";
  CharacterCodes2[CharacterCodes2["_0"] = 48] = "_0";
  CharacterCodes2[CharacterCodes2["_1"] = 49] = "_1";
  CharacterCodes2[CharacterCodes2["_2"] = 50] = "_2";
  CharacterCodes2[CharacterCodes2["_3"] = 51] = "_3";
  CharacterCodes2[CharacterCodes2["_4"] = 52] = "_4";
  CharacterCodes2[CharacterCodes2["_5"] = 53] = "_5";
  CharacterCodes2[CharacterCodes2["_6"] = 54] = "_6";
  CharacterCodes2[CharacterCodes2["_7"] = 55] = "_7";
  CharacterCodes2[CharacterCodes2["_8"] = 56] = "_8";
  CharacterCodes2[CharacterCodes2["_9"] = 57] = "_9";
  CharacterCodes2[CharacterCodes2["a"] = 97] = "a";
  CharacterCodes2[CharacterCodes2["b"] = 98] = "b";
  CharacterCodes2[CharacterCodes2["c"] = 99] = "c";
  CharacterCodes2[CharacterCodes2["d"] = 100] = "d";
  CharacterCodes2[CharacterCodes2["e"] = 101] = "e";
  CharacterCodes2[CharacterCodes2["f"] = 102] = "f";
  CharacterCodes2[CharacterCodes2["g"] = 103] = "g";
  CharacterCodes2[CharacterCodes2["h"] = 104] = "h";
  CharacterCodes2[CharacterCodes2["i"] = 105] = "i";
  CharacterCodes2[CharacterCodes2["j"] = 106] = "j";
  CharacterCodes2[CharacterCodes2["k"] = 107] = "k";
  CharacterCodes2[CharacterCodes2["l"] = 108] = "l";
  CharacterCodes2[CharacterCodes2["m"] = 109] = "m";
  CharacterCodes2[CharacterCodes2["n"] = 110] = "n";
  CharacterCodes2[CharacterCodes2["o"] = 111] = "o";
  CharacterCodes2[CharacterCodes2["p"] = 112] = "p";
  CharacterCodes2[CharacterCodes2["q"] = 113] = "q";
  CharacterCodes2[CharacterCodes2["r"] = 114] = "r";
  CharacterCodes2[CharacterCodes2["s"] = 115] = "s";
  CharacterCodes2[CharacterCodes2["t"] = 116] = "t";
  CharacterCodes2[CharacterCodes2["u"] = 117] = "u";
  CharacterCodes2[CharacterCodes2["v"] = 118] = "v";
  CharacterCodes2[CharacterCodes2["w"] = 119] = "w";
  CharacterCodes2[CharacterCodes2["x"] = 120] = "x";
  CharacterCodes2[CharacterCodes2["y"] = 121] = "y";
  CharacterCodes2[CharacterCodes2["z"] = 122] = "z";
  CharacterCodes2[CharacterCodes2["A"] = 65] = "A";
  CharacterCodes2[CharacterCodes2["B"] = 66] = "B";
  CharacterCodes2[CharacterCodes2["C"] = 67] = "C";
  CharacterCodes2[CharacterCodes2["D"] = 68] = "D";
  CharacterCodes2[CharacterCodes2["E"] = 69] = "E";
  CharacterCodes2[CharacterCodes2["F"] = 70] = "F";
  CharacterCodes2[CharacterCodes2["G"] = 71] = "G";
  CharacterCodes2[CharacterCodes2["H"] = 72] = "H";
  CharacterCodes2[CharacterCodes2["I"] = 73] = "I";
  CharacterCodes2[CharacterCodes2["J"] = 74] = "J";
  CharacterCodes2[CharacterCodes2["K"] = 75] = "K";
  CharacterCodes2[CharacterCodes2["L"] = 76] = "L";
  CharacterCodes2[CharacterCodes2["M"] = 77] = "M";
  CharacterCodes2[CharacterCodes2["N"] = 78] = "N";
  CharacterCodes2[CharacterCodes2["O"] = 79] = "O";
  CharacterCodes2[CharacterCodes2["P"] = 80] = "P";
  CharacterCodes2[CharacterCodes2["Q"] = 81] = "Q";
  CharacterCodes2[CharacterCodes2["R"] = 82] = "R";
  CharacterCodes2[CharacterCodes2["S"] = 83] = "S";
  CharacterCodes2[CharacterCodes2["T"] = 84] = "T";
  CharacterCodes2[CharacterCodes2["U"] = 85] = "U";
  CharacterCodes2[CharacterCodes2["V"] = 86] = "V";
  CharacterCodes2[CharacterCodes2["W"] = 87] = "W";
  CharacterCodes2[CharacterCodes2["X"] = 88] = "X";
  CharacterCodes2[CharacterCodes2["Y"] = 89] = "Y";
  CharacterCodes2[CharacterCodes2["Z"] = 90] = "Z";
  CharacterCodes2[CharacterCodes2["asterisk"] = 42] = "asterisk";
  CharacterCodes2[CharacterCodes2["backslash"] = 92] = "backslash";
  CharacterCodes2[CharacterCodes2["closeBrace"] = 125] = "closeBrace";
  CharacterCodes2[CharacterCodes2["closeBracket"] = 93] = "closeBracket";
  CharacterCodes2[CharacterCodes2["colon"] = 58] = "colon";
  CharacterCodes2[CharacterCodes2["comma"] = 44] = "comma";
  CharacterCodes2[CharacterCodes2["dot"] = 46] = "dot";
  CharacterCodes2[CharacterCodes2["doubleQuote"] = 34] = "doubleQuote";
  CharacterCodes2[CharacterCodes2["minus"] = 45] = "minus";
  CharacterCodes2[CharacterCodes2["openBrace"] = 123] = "openBrace";
  CharacterCodes2[CharacterCodes2["openBracket"] = 91] = "openBracket";
  CharacterCodes2[CharacterCodes2["plus"] = 43] = "plus";
  CharacterCodes2[CharacterCodes2["slash"] = 47] = "slash";
  CharacterCodes2[CharacterCodes2["formFeed"] = 12] = "formFeed";
  CharacterCodes2[CharacterCodes2["tab"] = 9] = "tab";
})(CharacterCodes || (CharacterCodes = {}));

// node_modules/jsonc-parser/lib/esm/impl/string-intern.js
var cachedSpaces = new Array(20).fill(0).map((_, index) => {
  return " ".repeat(index);
});
var maxCachedValues = 200;
var cachedBreakLinesWithSpaces = {
  " ": {
    "\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\n" + " ".repeat(index);
    }),
    "\r": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\r" + " ".repeat(index);
    }),
    "\r\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\r\n" + " ".repeat(index);
    })
  },
  "	": {
    "\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\n" + "	".repeat(index);
    }),
    "\r": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\r" + "	".repeat(index);
    }),
    "\r\n": new Array(maxCachedValues).fill(0).map((_, index) => {
      return "\r\n" + "	".repeat(index);
    })
  }
};

// node_modules/jsonc-parser/lib/esm/impl/parser.js
var ParseOptions;
(function(ParseOptions2) {
  ParseOptions2.DEFAULT = {
    allowTrailingComma: false
  };
})(ParseOptions || (ParseOptions = {}));

// node_modules/jsonc-parser/lib/esm/main.js
var ScanError;
(function(ScanError2) {
  ScanError2[ScanError2["None"] = 0] = "None";
  ScanError2[ScanError2["UnexpectedEndOfComment"] = 1] = "UnexpectedEndOfComment";
  ScanError2[ScanError2["UnexpectedEndOfString"] = 2] = "UnexpectedEndOfString";
  ScanError2[ScanError2["UnexpectedEndOfNumber"] = 3] = "UnexpectedEndOfNumber";
  ScanError2[ScanError2["InvalidUnicode"] = 4] = "InvalidUnicode";
  ScanError2[ScanError2["InvalidEscapeCharacter"] = 5] = "InvalidEscapeCharacter";
  ScanError2[ScanError2["InvalidCharacter"] = 6] = "InvalidCharacter";
})(ScanError || (ScanError = {}));
var SyntaxKind;
(function(SyntaxKind2) {
  SyntaxKind2[SyntaxKind2["OpenBraceToken"] = 1] = "OpenBraceToken";
  SyntaxKind2[SyntaxKind2["CloseBraceToken"] = 2] = "CloseBraceToken";
  SyntaxKind2[SyntaxKind2["OpenBracketToken"] = 3] = "OpenBracketToken";
  SyntaxKind2[SyntaxKind2["CloseBracketToken"] = 4] = "CloseBracketToken";
  SyntaxKind2[SyntaxKind2["CommaToken"] = 5] = "CommaToken";
  SyntaxKind2[SyntaxKind2["ColonToken"] = 6] = "ColonToken";
  SyntaxKind2[SyntaxKind2["NullKeyword"] = 7] = "NullKeyword";
  SyntaxKind2[SyntaxKind2["TrueKeyword"] = 8] = "TrueKeyword";
  SyntaxKind2[SyntaxKind2["FalseKeyword"] = 9] = "FalseKeyword";
  SyntaxKind2[SyntaxKind2["StringLiteral"] = 10] = "StringLiteral";
  SyntaxKind2[SyntaxKind2["NumericLiteral"] = 11] = "NumericLiteral";
  SyntaxKind2[SyntaxKind2["LineCommentTrivia"] = 12] = "LineCommentTrivia";
  SyntaxKind2[SyntaxKind2["BlockCommentTrivia"] = 13] = "BlockCommentTrivia";
  SyntaxKind2[SyntaxKind2["LineBreakTrivia"] = 14] = "LineBreakTrivia";
  SyntaxKind2[SyntaxKind2["Trivia"] = 15] = "Trivia";
  SyntaxKind2[SyntaxKind2["Unknown"] = 16] = "Unknown";
  SyntaxKind2[SyntaxKind2["EOF"] = 17] = "EOF";
})(SyntaxKind || (SyntaxKind = {}));
var ParseErrorCode;
(function(ParseErrorCode2) {
  ParseErrorCode2[ParseErrorCode2["InvalidSymbol"] = 1] = "InvalidSymbol";
  ParseErrorCode2[ParseErrorCode2["InvalidNumberFormat"] = 2] = "InvalidNumberFormat";
  ParseErrorCode2[ParseErrorCode2["PropertyNameExpected"] = 3] = "PropertyNameExpected";
  ParseErrorCode2[ParseErrorCode2["ValueExpected"] = 4] = "ValueExpected";
  ParseErrorCode2[ParseErrorCode2["ColonExpected"] = 5] = "ColonExpected";
  ParseErrorCode2[ParseErrorCode2["CommaExpected"] = 6] = "CommaExpected";
  ParseErrorCode2[ParseErrorCode2["CloseBraceExpected"] = 7] = "CloseBraceExpected";
  ParseErrorCode2[ParseErrorCode2["CloseBracketExpected"] = 8] = "CloseBracketExpected";
  ParseErrorCode2[ParseErrorCode2["EndOfFileExpected"] = 9] = "EndOfFileExpected";
  ParseErrorCode2[ParseErrorCode2["InvalidCommentToken"] = 10] = "InvalidCommentToken";
  ParseErrorCode2[ParseErrorCode2["UnexpectedEndOfComment"] = 11] = "UnexpectedEndOfComment";
  ParseErrorCode2[ParseErrorCode2["UnexpectedEndOfString"] = 12] = "UnexpectedEndOfString";
  ParseErrorCode2[ParseErrorCode2["UnexpectedEndOfNumber"] = 13] = "UnexpectedEndOfNumber";
  ParseErrorCode2[ParseErrorCode2["InvalidUnicode"] = 14] = "InvalidUnicode";
  ParseErrorCode2[ParseErrorCode2["InvalidEscapeCharacter"] = 15] = "InvalidEscapeCharacter";
  ParseErrorCode2[ParseErrorCode2["InvalidCharacter"] = 16] = "InvalidCharacter";
})(ParseErrorCode || (ParseErrorCode = {}));

// src/preferences.ts
function preferenceFields(value) {
  return Object.fromEntries(settingKeys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
}
function validatePreferenceFields(overrides) {
  const fields = preferenceFields(overrides);
  if (fields.models === null) delete fields.models;
  return validateSettings(fields);
}
function applyPreferenceChange(overrides, input) {
  const invalid = () => new Error("Prediction preference changes are invalid.");
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !["fields", "reset", "removeModels"].includes(key)) || !input.fields || typeof input.fields !== "object" || Array.isArray(input.fields) || Object.entries(input.fields).some(([key, value]) => !settingKeys.includes(key) || value === void 0) || input.removeModels !== void 0 && input.removeModels !== true || input.removeModels && Object.hasOwn(input.fields, "models") || input.reset !== void 0 && (!Array.isArray(input.reset) || new Set(input.reset).size !== input.reset.length || input.reset.some((key) => !settingKeys.includes(key) || Object.hasOwn(input.fields, key) || key === "models" && input.removeModels)) || validateSettings(input.fields).length) throw invalid();
  const next = { ...overrides, ...input.fields };
  for (const key of input.reset ?? []) delete next[key];
  if (input.removeModels) next.models = null;
  if (validatePreferenceFields(next).length) throw invalid();
  return next;
}
function resolvePreferences(overrides, contextFile) {
  const fields = preferenceFields(overrides);
  if (fields.models === null) delete fields.models;
  const rawOptions = { ...fields, ...contextFile === void 0 ? {} : { contextFile } };
  const origins = Object.fromEntries(settingKeys.map((key) => [key, Object.hasOwn(overrides, key) ? "preferences" : "default"]));
  return { rawOptions, fields, origins, issues: validateSettings(fields, contextFile) };
}

// src/setup.ts
function clonePlain(value) {
  if (Array.isArray(value)) return value.map((item) => clonePlain(item));
  if (value && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clonePlain(item)]));
  }
  return value;
}
var settingKeys = ["models", "enabled", "automatic", "escalation", "timeoutMs", "contextTurns", "debug", "includeGithubPRContext"];
async function waitForSetupSnapshot(read, signal) {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(2e3)]);
  for (; ; ) {
    try {
      return await abortable(() => read(waiting), waiting);
    } catch (error) {
      waiting.throwIfAborted();
      if (!error || typeof error !== "object" || !("type" in error) || error.type !== "rpc.unavailable") throw error;
      await abortable(() => new Promise((resolve) => setTimeout(resolve, 100)), waiting);
    }
  }
}
async function readContextStatus(read, signal) {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(2e3)]);
  for (; ; ) {
    try {
      return await abortable(() => read(waiting), waiting);
    } catch (error) {
      signal.throwIfAborted();
      if (waiting.aborted) return "unavailable";
      const type = error && typeof error === "object" && "type" in error ? error.type : void 0;
      if (type === "rpc.method_not_found") return "unsupported";
      if (type !== "rpc.unavailable") return "unavailable";
      await abortable(() => new Promise((resolve) => setTimeout(resolve, 100)), waiting).catch(() => {
      });
    }
  }
}
function validateSettings(fields, contextFile) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error("Settings must be an object.");
  if (Object.keys(fields).some((key) => !settingKeys.includes(key))) throw new Error("Unknown setting.");
  for (const field of ["timeoutMs", "contextTurns"]) {
    if (fields[field] === null) return [{ field, severity: "error", code: "invalid_value", message: "Enter a whole number." }];
  }
  const parsed = parseOptions({ ...fields, contextFile });
  if (parsed.ok) return [];
  const contextIssue = parsed.reason.startsWith("contextFile");
  return [{ field: contextIssue ? "contextFile" : settingKeys.find((key) => parsed.reason.startsWith(key)) ?? "models", severity: "error", code: "invalid_value", message: parsed.reason + (contextIssue ? ". Correct it in predictions.json on the server." : "") }];
}
var blocksSave = (issues) => issues.some((issue) => issue.severity === "error" && issue.code !== "unsafe_context_file");
function createSetupEditor(api, changed) {
  const state = { fields: {}, reset: [], origins: resolvePreferences({}).origins, issues: [], dirty: false, loading: false, previewing: false, saving: false, blocked: false, contextLoading: false };
  const lifetime = new AbortController();
  let generation = 0, contextRequest = 0, previewAbort;
  const notify = () => {
    if (!lifetime.signal.aborted) changed();
  };
  const resetPreview = () => {
    generation++;
    previewAbort?.abort();
    state.preview = void 0;
    state.previewing = false;
    state.previewError = void 0;
  };
  const groups = () => {
    try {
      state.groups = readGroups(state.fields);
    } catch {
      state.groups = void 0;
    }
  };
  const update = () => {
    state.issues = validateSettings(state.fields);
    const snapshot = state.snapshot;
    const edits = snapshot ? changedFields(snapshot.fields, state.fields) : {};
    state.dirty = !!snapshot && (state.reset.length > 0 || Object.keys(edits).length > 0 || state.contextChange !== void 0);
    if (snapshot) state.origins = Object.fromEntries(settingKeys.map((key) => [key, state.reset.includes(key) ? "default" : Object.hasOwn(edits, key) ? "preferences" : snapshot.origins[key]]));
    groups();
    notify();
  };
  const displayed = (snapshot) => {
    const effective = snapshot.effective;
    if (snapshot.writable || !effective) return snapshot;
    const { models, contextFile: _contextFile, ...rest } = effective;
    return { ...snapshot, fields: { ...rest, ...models ? { models: models.map((group) => group.split(",").map((selector) => selector.trim())) } : {} } };
  };
  const adopt = (incoming) => {
    const snapshot = displayed(incoming);
    state.snapshot = clonePlain(snapshot);
    state.fields = clonePlain(snapshot.fields);
    state.reset = [];
    state.origins = { ...snapshot.origins };
    state.issues = [...snapshot.issues];
    state.dirty = false;
    groups();
  };
  const readback = async () => {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(3e3)]);
    for (; ; ) {
      try {
        return await abortable(() => api.read(signal), signal);
      } catch {
        signal.throwIfAborted();
        await abortable(() => new Promise((resolve) => setTimeout(resolve, 100)), signal);
      }
    }
  };
  const contextConfirmed = async (change) => {
    if (change === void 0) return true;
    const read = api.contextStatus?.bind(api);
    if (!read) return false;
    try {
      const status = await read(lifetime.signal);
      if (typeof status !== "object") return false;
      return change === "managed" ? status.set && status.managed && status.state !== "missing" : !status.set;
    } catch {
      return false;
    }
  };
  const refreshContext = async () => {
    const request = ++contextRequest;
    const read = api.contextStatus?.bind(api);
    if (!read) {
      state.context = "unavailable";
      state.contextLoading = false;
      notify();
      return;
    }
    state.contextLoading = true;
    notify();
    try {
      const status = await abortable(() => read(lifetime.signal), lifetime.signal);
      if (request === contextRequest && !lifetime.signal.aborted) {
        state.context = status;
        if (status === "unsupported" && state.contextChange !== void 0 && !state.saving && !state.blocked) {
          state.contextChange = void 0;
          update();
        }
      }
    } catch {
      if (request === contextRequest && !lifetime.signal.aborted) state.context = "unavailable";
    } finally {
      if (request === contextRequest) {
        state.contextLoading = false;
        if (state.lastSave?.kind === "invalid" && state.lastSave.issues[0]?.code === "context_status_pending") state.lastSave = void 0;
        notify();
      }
    }
  };
  return {
    state: () => state,
    refreshContext,
    setContextFile(change) {
      if (lifetime.signal.aborted || state.loading || state.saving) return;
      if (change !== void 0 && (!state.snapshot?.writable || typeof state.context !== "object")) return;
      state.contextChange = change;
      state.lastSave = void 0;
      update();
    },
    async load() {
      if (lifetime.signal.aborted || state.saving) return;
      resetPreview();
      const revision = generation;
      state.loading = true;
      state.error = void 0;
      state.contextChange = void 0;
      update();
      const context = refreshContext();
      try {
        const snapshot = await abortable(() => api.read(lifetime.signal), lifetime.signal);
        if (revision !== generation || lifetime.signal.aborted) return;
        adopt(snapshot);
        state.blocked = false;
        state.lastSave = void 0;
      } catch {
        if (revision === generation && !lifetime.signal.aborted) state.error = "Settings are unavailable. Reopen settings to try again.";
      } finally {
        if (revision === generation) {
          state.loading = false;
          notify();
        }
      }
      await context;
    },
    change(fields) {
      if (lifetime.signal.aborted || state.loading || state.saving || !state.snapshot) return;
      validateSettings(fields);
      state.reset = state.reset.filter((key) => !Object.hasOwn(fields, key));
      resetPreview();
      state.fields = { ...state.fields, ...clonePlain(fields) };
      state.lastSave = void 0;
      update();
    },
    resetPreferences() {
      if (lifetime.signal.aborted || state.loading || state.saving || !state.snapshot?.writable) return;
      resetPreview();
      state.fields = {};
      state.reset = settingKeys.filter((key) => Object.hasOwn(state.snapshot.overrides, key));
      state.lastSave = void 0;
      update();
    },
    setGroups(value) {
      this.change(patchGroups(value));
    },
    async preview() {
      if (lifetime.signal.aborted || state.saving || !state.snapshot) return;
      resetPreview();
      const revision = generation;
      const abort = new AbortController();
      previewAbort = abort;
      const signal = AbortSignal.any([abort.signal, lifetime.signal]);
      state.previewing = true;
      state.previewError = void 0;
      notify();
      try {
        const result = await abortable(() => api.preview(clonePlain(state.fields), signal), signal);
        if (revision !== generation || signal.aborted) return;
        state.preview = result;
        state.issues = result.issues;
      } catch {
        if (revision === generation && !signal.aborted) state.previewError = "Model preview is unavailable.";
      } finally {
        if (revision === generation) {
          state.previewing = false;
          notify();
        }
      }
    },
    async save() {
      const failed = (message) => ({ kind: "failed", message });
      if (lifetime.signal.aborted || state.loading || state.saving || !state.snapshot) return failed("Settings are unavailable.");
      if (state.blocked) {
        state.lastSave = failed("Reload settings before trying again. Reloading discards your unsaved changes.");
        notify();
        return state.lastSave;
      }
      const issues = validateSettings(state.fields);
      if (issues.length) {
        state.issues = issues;
        notify();
        return { kind: "invalid", issues };
      }
      if (!state.dirty) return failed("No changes to save.");
      if (!state.snapshot.writable) return { kind: "read_only", message: state.snapshot.reason ?? "This configuration is read-only." };
      if (state.contextChange !== void 0 && (state.contextLoading || typeof state.context !== "object")) {
        const refused = { kind: "invalid", issues: [state.contextLoading ? { field: "contextFile", severity: "error", code: "context_status_pending", message: "Checking the context file\u2026" } : { field: "contextFile", severity: "error", code: "context_status_unavailable", message: "Context file status is unavailable right now." }] };
        state.lastSave = refused;
        notify();
        return refused;
      }
      resetPreview();
      const before = state.snapshot;
      const expected = clonePlain(state.fields);
      const patch = changedFields(before.fields, expected);
      for (const key of state.reset) delete patch[key];
      const removeModels = Object.hasOwn(patch, "models") && patch.models === void 0;
      if (removeModels) delete patch.models;
      const contextFile = state.contextChange;
      const input = { revision: before.revision, fields: patch, ...removeModels ? { removeModels: true } : {}, ...state.reset.length ? { reset: [...state.reset] } : {}, ...contextFile ? { contextFile } : {} };
      const { revision: _revision, contextFile: _contextFile, ...change } = input;
      const overrides = applyPreferenceChange(before.overrides, change);
      state.saving = true;
      state.error = void 0;
      notify();
      let result;
      try {
        try {
          result = await abortable(() => api.save(input, lifetime.signal), lifetime.signal);
        } catch {
        }
        if (result?.kind === "saved") result = { kind: "saved_not_active", revision: result.revision, message: "Saved on disk. Effective activation is not verified." };
        const acknowledged = result?.kind === "saved_not_active";
        if (lifetime.signal.aborted) return failed("Settings editor closed.");
        if (!result || result.kind === "saved_not_active" || result.kind === "failed") {
          try {
            const fresh = await readback();
            lifetime.signal.throwIfAborted();
            const fieldsMatch = settingKeys.every((key) => JSON.stringify(fresh.fields[key]) === JSON.stringify(expected[key]));
            const overridesMatch = settingKeys.every((key) => Object.hasOwn(fresh.overrides, key) === Object.hasOwn(overrides, key) && JSON.stringify(fresh.overrides[key]) === JSON.stringify(overrides[key]));
            if (fresh.writable && fresh.source === before.source && fresh.revision !== before.revision && fieldsMatch && overridesMatch) {
              if (!await contextConfirmed(contextFile)) {
                if (!acknowledged) result = void 0;
              } else {
                const parsed = parseOptions(expected);
                const active = parsed.ok && !!fresh.effective && fresh.activeRevision === fresh.revision && settingKeys.every((key) => JSON.stringify(fresh.effective[key]) === JSON.stringify(parsed.value[key]));
                result = active ? { kind: "saved", revision: fresh.revision, serviceVersion: fresh.serviceVersion } : { kind: "saved_not_active", revision: fresh.revision, message: "Saved on disk. Effective activation is not verified." };
                adopt(fresh);
                state.contextChange = void 0;
                void refreshContext();
              }
            }
          } catch {
          }
        }
        if (lifetime.signal.aborted) return failed("Settings editor closed.");
        result ??= failed("Changes may have been saved. Reopen settings before trying again.");
        if (state.dirty && result.kind !== "invalid") state.blocked = true;
        state.lastSave = result;
        if (result.kind === "invalid") state.issues = result.issues;
        return result;
      } finally {
        if (!lifetime.signal.aborted) {
          state.saving = false;
          notify();
        }
      }
    },
    discard() {
      if (!lifetime.signal.aborted && !state.saving && state.snapshot) {
        resetPreview();
        state.contextChange = void 0;
        adopt(state.snapshot);
        notify();
      }
    },
    dispose() {
      lifetime.abort();
      previewAbort?.abort();
      generation++;
      api.dispose?.();
    }
  };
}
function parseSelector(selector, catalog) {
  const hash = selector.indexOf("#");
  const base = hash < 0 ? selector : selector.slice(0, hash);
  const model = catalog.find((item) => item.providerID + "/" + item.id === base);
  return model ? { kind: "model", model, variant: hash < 0 ? void 0 : selector.slice(hash + 1) } : { kind: "pattern" };
}
function readGroups(fields) {
  if (fields.models === void 0) return void 0;
  const parsed = parseOptions({ models: fields.models });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value.models.map((group) => group.split(",").map((entry) => entry.trim()));
}
function patchGroups(groups) {
  return { models: groups?.length ? groups.map((group) => [...group]) : void 0 };
}
function changedFields(original, draft) {
  return Object.fromEntries(settingKeys.filter((key) => Object.hasOwn(draft, key) && JSON.stringify(original[key]) !== JSON.stringify(draft[key])).map((key) => [key, draft[key]]));
}

// src/setup-copy.ts
var setupText = {
  warning: "Avoid saving prediction preferences from multiple places at once. Simultaneous saves can overwrite each other's changes, including different settings. The recovery copy may not contain those changes.",
  scope: "Settings apply to user prediction preferences on the selected server. They affect all projects using this configuration directory.",
  defaults: "Reset to defaults removes saved settings shown here after you save.",
  contextFile: "Standing notes about you and your work, sent to prediction providers with every request. Up to 8 KB of text.",
  // The old-server row keeps this sentence until the server can manage the file.
  contextFileManual: "Set contextFile in predictions.json on the OpenCode server. Its contents go to prediction providers.",
  github: "When enabled, descriptions and metadata from linked public and accessible private GitHub PRs may be sent to every attempted prediction provider, including fallback and paid models.",
  order: "Groups run top to bottom. A later group is tried when every model above it fails. With Escalation set to Automatically, another model is also tried once after no suggestion. Within a group, entry order sets the first preference and runtime ranking can reorder it.",
  cost: "Match counts check model names only and send no conversation. Predictions use provider quota and may incur charges; a model's name does not mean it is free.",
  escalation: "Errors always fall back to the next model automatically. Escalation only controls what happens when a model gives no suggestion.",
  disabled: "Controls stay editable while predictions are off; changes apply when you turn them on.",
  // Toast title for a settings action that failed. No 0.5.0 string fits a generic failure.
  actionFailed: "Could not complete that action. Try again."
};
var setupTUIText = {
  scope: setupText.scope,
  fuller: setupText.defaults + "\n\n" + setupText.warning
};
var grouped = (count) => String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
var contextFileText = {
  checking: "Checking the context file\u2026",
  unavailable: "Context file status is unavailable right now.",
  unsupported: "Update the Predictions plugin on the server to manage the context file here.",
  // Save adopts an existing file as it is, so this must not promise a new, empty one.
  staged: "Save will use predictions-context.md. If it already exists, its current text will be sent with predictions.",
  stagedOff: "The context file will stop being used when you save. The file stays on disk.",
  empty: "Empty \u2014 nothing is sent until you add text.",
  openFailed: "Could not open the file on this computer.",
  okLine: (path, bytes) => `${path} \xB7 ${grouped(bytes)} of 8,192 bytes`,
  // The reason a set file cannot be used, or undefined when it can.
  issue: (state, bytes) => {
    if (state === "missing") return "Missing";
    if (state === "invalid") return "Not UTF-8 text";
    if (state === "unreadable") return "Cannot be read";
    if (state === "too_large") return bytes === void 0 ? "Too large" : `Too large: ${grouped(bytes)} of 8,192 bytes`;
    return void 0;
  },
  // Names the file manager of the OS this desktop runs on.
  reveal: (os) => os === "macos" ? "Show in Finder" : os === "windows" ? "Show in File Explorer" : "Show in Folder"
};
var contextFileIssue = (state) => state?.issues.find((issue) => issue.field === "contextFile")?.message ?? state?.snapshot?.issues.find((issue) => issue.field === "contextFile")?.message;

// src/setup-gui-context.ts
var rowID = "predictions-advanced-context-file";
var openFailedByEditor = /* @__PURE__ */ new WeakMap();
var asciiLower = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
var hasParentSegment = (path) => path.split(/[\\/]/).includes("..");
function normalizePath(raw, windows) {
  if (!raw) return void 0;
  let root;
  let rest;
  if (windows) {
    const slash = raw.replace(/\\/g, "/");
    const drive = /^([A-Za-z]):\/(.*)$/.exec(slash);
    const unc = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(slash);
    if (drive) {
      root = `${asciiLower(drive[1])}:/`;
      rest = drive[2];
    } else if (unc && ![unc[1], unc[2]].some((part) => part === "." || part === "..")) {
      root = asciiLower(`//${unc[1]}/${unc[2]}/`);
      rest = unc[3] ?? "";
    } else {
      return void 0;
    }
  } else {
    if (!raw.startsWith("/")) return void 0;
    root = "/";
    rest = raw.slice(1);
  }
  const stack = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return void 0;
    stack.push(seg);
  }
  const joined = root + stack.join("/");
  return { root, path: windows ? asciiLower(joined) : joined };
}
function isInsideWorkspace(filePath, directory, platform) {
  if (!directory || /[\\/]$/.test(filePath) || hasParentSegment(filePath) || hasParentSegment(directory)) return false;
  const windows = platform === "windows";
  const dir = normalizePath(directory, windows);
  const file = normalizePath(filePath, windows);
  if (!dir || !file || dir.root !== file.root) return false;
  const prefix2 = dir.path.endsWith("/") ? dir.path : `${dir.path}/`;
  return file.path.startsWith(prefix2) && file.path.length > prefix2.length;
}
function contextAccess(ctx) {
  const value = ctx.state();
  const view = !value || value.contextLoading || value.context === void 0 ? "checking" : value.context === "unsupported" || value.context === "unavailable" ? value.context : value.context.set ? "set" : "unset";
  const status = typeof value?.context === "object" && value.context.set ? value.context : void 0;
  const target = status && status.state !== "missing" && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(status.absolute) ? status : void 0;
  const revealable = view === "set" && !!ctx.pinned()?.local && !!target;
  const openable = revealable && target !== void 0 && target.state !== "unreadable" && isInsideWorkspace(target.absolute, ctx.pinned()?.directory, ctx.host.system.platform) && (target.managed || /\.(?:md|markdown|txt)$/i.test(target.absolute));
  return { view, status, target, revealable, openable };
}
function contextFileRow(ctx) {
  const ui = ctx.host.ui;
  const value = ctx.state();
  const editor = ctx.editor();
  const { view, status, revealable, openable } = contextAccess(ctx);
  const staged = value?.contextChange;
  const stagedCopy = staged === "managed" ? contextFileText.staged : staged === "none" ? contextFileText.stagedOff : void 0;
  const missing = status?.state === "missing";
  const contextLocked = ctx.locked() || !!value?.contextLoading;
  const pathLine = status ? status.state === "ok" && status.bytes !== void 0 && !staged ? contextFileText.okLine(status.path, status.bytes) : status.path : void 0;
  const issueLine = status && !staged ? contextFileText.issue(status.state, status.bytes) : void 0;
  const openFailed = editor ? !!openFailedByEditor.get(editor) : false;
  const fieldIssue = contextFileIssue(value);
  const descriptionLines = [];
  if (view === "checking") {
    descriptionLines.push(contextFileText.checking);
  } else if (view === "unsupported") {
    descriptionLines.push(setupText.contextFileManual, contextFileText.unsupported);
  } else if (view === "unavailable") {
    descriptionLines.push(contextFileText.unavailable);
    if (stagedCopy) descriptionLines.push(stagedCopy);
  } else if (view === "unset") {
    descriptionLines.push(stagedCopy ?? setupText.contextFile);
  } else {
    if (pathLine) descriptionLines.push(pathLine);
    if (!staged && status?.state === "empty") descriptionLines.push(contextFileText.empty);
    if (stagedCopy) descriptionLines.push(stagedCopy);
  }
  const stageContext = (change) => {
    ctx.editor()?.setContextFile(change);
  };
  const openContextFile = (show) => {
    const now = contextAccess(ctx);
    const activeEditor = ctx.editor();
    const target = now.target;
    if (!target || !activeEditor || !(show ? now.revealable : now.openable)) return;
    let opened = false;
    try {
      opened = Boolean(show ? ctx.host.system.reveal(target.absolute) : ctx.host.system.openPath(target.absolute));
    } catch {
      opened = false;
    }
    const nextFailed = !opened;
    if (Boolean(openFailedByEditor.get(activeEditor)) !== nextFailed) {
      openFailedByEditor.set(activeEditor, nextFailed);
      ctx.refresh();
    }
  };
  const actionButton = (text, onPress, opts) => ui.button({
    text,
    size: "small",
    variant: opts?.variant ?? "neutral",
    ...opts?.disabled !== void 0 ? { disabled: opts.disabled } : {},
    ...opts?.focusReturn !== void 0 ? { focusReturn: opts.focusReturn } : {},
    onPress
  });
  const buttons = [];
  if (view === "unset" && !staged) {
    buttons.push(actionButton("Use a context file", () => stageContext("managed"), { variant: "contrast", disabled: contextLocked, focusReturn: rowID }));
  }
  if (view === "set" && !staged && missing && status?.managed === true) {
    buttons.push(actionButton("Create it again", () => stageContext("managed"), { disabled: contextLocked, focusReturn: rowID }));
  }
  if (view === "set" && !staged && missing && status?.managed === false) {
    buttons.push(actionButton("Use predictions-context.md instead", () => stageContext("managed"), { disabled: contextLocked, focusReturn: rowID }));
  }
  if (staged) {
    buttons.push(actionButton("Undo", () => stageContext(void 0), { disabled: contextLocked, focusReturn: rowID }));
  }
  if (view === "set" && !staged) {
    buttons.push(actionButton("Stop using", () => stageContext("none"), { disabled: contextLocked, focusReturn: rowID }));
  }
  if (openable) {
    buttons.push(actionButton("Open file", () => openContextFile(false)));
  }
  if (revealable) {
    buttons.push(actionButton(contextFileText.reveal(ctx.host.system.platform), () => openContextFile(true)));
  }
  if (view === "unset" || view === "set" || view === "unavailable") {
    buttons.push(actionButton("Check again", () => {
      void ctx.editor()?.refreshContext();
    }, { disabled: !!value?.contextLoading }));
  }
  const extras = [];
  if (issueLine) {
    extras.push(
      ui.row({ gap: 6, align: "center" }, [
        ui.icon("outline-hexagonal-warning", { size: 16, tone: "warning" }),
        ui.text(issueLine, { size: 12, color: "status-warning", wrap: true })
      ])
    );
  }
  if (openFailed) {
    extras.push(ui.text(contextFileText.openFailed, { role: "alert", size: 12, color: "status-danger", wrap: true }));
  }
  if (fieldIssue) {
    extras.push(ui.text(fieldIssue, { role: "alert", size: 12, color: "status-danger", wrap: true }));
  }
  const actionNode = view === "checking" ? ui.loader({}) : buttons.length > 0 ? ui.row({ gap: 8, wrap: true, justify: "end" }, buttons) : void 0;
  const control = extras.length > 0 ? ui.col({ gap: 6, align: "end" }, [...actionNode ? [actionNode] : [], ...extras]) : actionNode;
  return ui.settingsRow(
    {
      key: rowID,
      id: rowID,
      title: "Context file",
      description: descriptionLines.join("\n")
    },
    control
  );
}

// src/setup-gui-api.ts
var saveDeadlineMs = 12e3;
var saveTimeoutSeconds = 12;
function createGUISetupAPI(host, target) {
  const pinned = { server: target.server, directory: target.directory };
  const ensureServer = () => {
    if (!host.servers.list().some((server) => server.key === pinned.server)) {
      throw new Error("This setup target changed. Reopen settings.");
    }
  };
  return {
    async read(signal) {
      const snapshot = await waitForSetupSnapshot(async (waitSignal) => {
        ensureServer();
        try {
          return await callRpc(host, "settingsV2", {}, { ...pinned, signal: waitSignal });
        } finally {
          if (!waitSignal.aborted) ensureServer();
        }
      }, signal);
      ensureServer();
      return snapshot;
    },
    async preview(fields, signal) {
      ensureServer();
      const result = await callRpc(host, "previewSettings", { fields }, { ...pinned, signal });
      ensureServer();
      return result;
    },
    // A reply, or an old server's refusal, counts only while the pinned server is still present.
    contextStatus: async (signal) => await readContextStatus(async (waitSignal) => {
      ensureServer();
      try {
        return await callRpc(host, "contextFileStatus", {}, { ...pinned, signal: waitSignal });
      } finally {
        if (!waitSignal.aborted) ensureServer();
      }
    }, signal),
    async save(input, signal) {
      signal.throwIfAborted();
      ensureServer();
      const waiting = AbortSignal.any([signal, AbortSignal.timeout(saveDeadlineMs)]);
      const result = await abortable(
        () => callRpc(host, "saveSettings", input, { ...pinned, signal: waiting, timeoutSeconds: saveTimeoutSeconds }),
        waiting
      );
      ensureServer();
      return result;
    }
  };
}

// src/setup-gui-models.ts
var DEFAULT_VARIANT = "#default";
var previewDelayMs = 300;
var previewTimers = /* @__PURE__ */ new WeakMap();
var patternStates = /* @__PURE__ */ new WeakMap();
var nextPatternSessionId = 0;
function readDraftGroups(fields) {
  if (!fields) return [];
  try {
    return readGroups(fields) ?? [];
  } catch {
    return [];
  }
}
function clearPreviewTimer(ctx) {
  const timer = previewTimers.get(ctx);
  if (timer === void 0) return;
  clearTimeout(timer);
  previewTimers.delete(ctx);
}
function cancelModelPreview(ctx) {
  clearPreviewTimer(ctx);
}
function syncModelPreview(ctx) {
  const ed = ctx.editor();
  const value = ctx.state();
  const groups = readDraftGroups(value?.fields);
  if (!ed || !value?.snapshot || !groups.length || value.preview || value.previewing || value.previewError || value.loading || value.saving) {
    clearPreviewTimer(ctx);
    return;
  }
  clearPreviewTimer(ctx);
  previewTimers.set(
    ctx,
    setTimeout(() => {
      previewTimers.delete(ctx);
      if (ctx.editor() !== ed) return;
      const latest = ctx.state();
      if (!latest?.snapshot || !readDraftGroups(latest.fields).length || latest.preview || latest.previewing || latest.previewError || latest.loading || latest.saving) {
        return;
      }
      void ed.preview();
    }, previewDelayMs)
  );
}
function getPatternState(host) {
  let entry = patternStates.get(host);
  if (!entry) {
    const editor = host.editor("");
    const signal = host.signal();
    editor.onChange(() => signal.fire());
    entry = { editor, signal };
    patternStates.set(host, entry);
  }
  return entry;
}
function modelName(selector, catalog) {
  const hash = selector.indexOf("#");
  const base = hash < 0 ? selector : selector.slice(0, hash);
  const model = catalog.find((item) => item.providerID + "/" + item.id === base);
  return model ? model.name ?? model.id : void 0;
}
function display(selector, catalog) {
  return modelName(selector, catalog) ?? selector;
}
function selectorFor(model, variant) {
  return model.providerID + "/" + model.id + (variant ? "#" + variant : "");
}
function entryDetail(selector, catalog) {
  const parsed = parseSelector(selector, catalog);
  if (parsed.kind === "model") {
    return parsed.model.providerID + "/" + parsed.model.id + (parsed.variant ? ` \xB7 Reasoning: ${parsed.variant}` : "");
  }
  return selector.includes("*") ? "Pattern" : void 0;
}
function press(ctx, action) {
  return () => {
    void (async () => {
      await action();
    })().catch(() => {
      ctx.host.toast({ title: setupText.actionFailed, variant: "error", persistent: false, duration: 8 });
    });
  };
}
function swap(items, from, to) {
  const copy = [...items];
  [copy[from], copy[to]] = [copy[to], copy[from]];
  return copy;
}
function issuesFor(state, group, entry) {
  return (state?.issues ?? []).filter(
    (issue) => issue.field === "models" && issue.group === group && (entry === void 0 ? issue.entry === void 0 : issue.entry === entry)
  );
}
function editName(selector, group, entry, catalog) {
  return `Edit ${display(selector, catalog)}, group ${group + 1}, entry ${entry + 1}`;
}
function actionMenuName(selector, group, entry, catalog) {
  return `Actions for ${display(selector, catalog)}, group ${group + 1}, entry ${entry + 1}`;
}
function setGroups(ctx, value) {
  ctx.editor()?.setGroups(value.filter((group) => group.length));
}
function afterRemoval(ctx, index, remaining) {
  if (remaining.length === 0) {
    ctx.host.layout.focus("predictions-models-add-model");
    return;
  }
  const target = remaining[index] ? index : Math.max(0, index - 1);
  ctx.host.layout.focus(`predictions-group-${target}-actions`);
}
function addTo(ctx, targetEditor, destination, selector) {
  if (!targetEditor || ctx.editor() !== targetEditor || ctx.locked()) return;
  const next = readDraftGroups(ctx.state()?.fields).map((group) => [...group]);
  if (destination === "new" || !next[destination]) next.push([selector]);
  else next[destination].push(selector);
  setGroups(ctx, next);
}
function replaceAt(ctx, targetEditor, group, entry, was, selector) {
  const currentGroups = readDraftGroups(ctx.state()?.fields);
  if (!targetEditor || ctx.editor() !== targetEditor || ctx.locked() || currentGroups[group]?.[entry] !== was) return;
  const next = currentGroups.map((items) => [...items]);
  next[group][entry] = selector;
  setGroups(ctx, next);
  ctx.host.layout.focus(`predictions-entry-${group}-${entry}-edit`);
}
async function pickModel(ctx, current) {
  const ed = ctx.editor();
  const catalog = ctx.state()?.snapshot?.catalog ?? [];
  if (!catalog.length) {
    await ctx.host.dialogs.alert({
      title: "No models available",
      body: "This server lists no models. Add a model pattern instead, or connect a provider in OpenCode."
    });
    return void 0;
  }
  const parsed = current === void 0 ? void 0 : parseSelector(current, catalog);
  const was = parsed?.kind === "model" ? parsed : void 0;
  const wasBase = was ? was.model.providerID + "/" + was.model.id : void 0;
  const pickedBase = await ctx.host.dialogs.select({
    title: current === void 0 ? "Add a model" : "Change model",
    placeholder: "Search by provider or model name",
    ...wasBase !== void 0 ? { value: wasBase } : {},
    options: catalog.map((item) => ({
      value: item.providerID + "/" + item.id,
      label: item.name ?? item.id,
      description: item.providerID + "/" + item.id + (item.enabled ? "" : " \u2014 disabled"),
      group: item.providerID
    }))
  });
  if (pickedBase === void 0 || ctx.editor() !== ed) return void 0;
  const model = catalog.find((item) => item.providerID + "/" + item.id === pickedBase);
  if (!model) return void 0;
  if (!model.variants.length) return selectorFor(model, void 0);
  const kept = model === was?.model && was.variant !== void 0 && model.variants.some((item) => item.id === was.variant) ? was.variant : DEFAULT_VARIANT;
  const pickedVariant = await ctx.host.dialogs.select({
    title: `Reasoning for ${model.name ?? model.id}`,
    value: kept,
    options: [{ value: DEFAULT_VARIANT, label: "Default reasoning" }, ...model.variants.map((item) => ({ value: item.id, label: item.id }))]
  });
  if (pickedVariant === void 0 || ctx.editor() !== ed) return void 0;
  return selectorFor(model, pickedVariant === DEFAULT_VARIANT ? void 0 : pickedVariant);
}
async function addModel(ctx, destination, expectedEditor) {
  const ed = expectedEditor ?? ctx.editor();
  if (!ed || ctx.editor() !== ed || ctx.locked()) return;
  const selector = await pickModel(ctx);
  if (selector) addTo(ctx, ed, destination, selector);
}
function openPatternDialog(ctx, options) {
  const state = getPatternState(ctx.host);
  const sessionId = ++nextPatternSessionId;
  state.session = { id: sessionId, onDone: options.onDone };
  state.editor.set(options.initial ?? "");
  ctx.openPattern({
    sessionId,
    ...options.initial !== void 0 ? { initial: options.initial } : {}
  });
}
async function editEntry(ctx, group, entry) {
  const ed = ctx.editor();
  const was = readDraftGroups(ctx.state()?.fields)[group]?.[entry];
  if (!ed || was === void 0 || ctx.locked()) return;
  const catalog = ctx.state()?.snapshot?.catalog ?? [];
  if (parseSelector(was, catalog).kind === "pattern") {
    openPatternDialog(ctx, {
      initial: was,
      onDone: (selector2) => replaceAt(ctx, ed, group, entry, was, selector2)
    });
    return;
  }
  const selector = await pickModel(ctx, was);
  if (selector) replaceAt(ctx, ed, group, entry, was, selector);
}
async function openAddMenu(ctx, anchorKey, label, destination) {
  const ed = ctx.editor();
  if (!ed || ctx.locked()) return;
  const picked = await ctx.host.menu({
    anchorKey,
    label,
    items: [
      { id: "model", label: "Model\u2026", icon: "models" },
      { id: "pattern", label: "Pattern\u2026 (for example provider/family-*)", icon: "code" }
    ]
  });
  if (!picked || ctx.editor() !== ed || ctx.locked()) return;
  if (picked === "model") {
    await addModel(ctx, destination, ed);
  } else if (picked === "pattern") {
    openPatternDialog(ctx, { onDone: (selector) => addTo(ctx, ed, destination, selector) });
  }
}
async function openGroupActionsMenu(ctx, index) {
  const ed = ctx.editor();
  const currentGroups = readDraftGroups(ctx.state()?.fields);
  const group = currentGroups[index];
  if (!ed || !group || ctx.locked()) return;
  const picked = await ctx.host.menu({
    anchorKey: `predictions-group-${index}-actions`,
    label: `Group ${index + 1} actions`,
    items: [
      { id: "up", label: "Move group up", disabled: index === 0 },
      { id: "down", label: "Move group down", disabled: index === currentGroups.length - 1 },
      { separator: true },
      { id: "remove", label: "Remove group", icon: "outline-trash" }
    ]
  });
  if (!picked || ctx.editor() !== ed || ctx.locked()) return;
  const latestGroups = readDraftGroups(ctx.state()?.fields);
  if (picked === "up" || picked === "down") {
    const to = picked === "up" ? index - 1 : index + 1;
    if (to < 0 || to >= latestGroups.length || !latestGroups[index]) return;
    setGroups(ctx, swap(latestGroups, index, to));
    ctx.host.layout.focus(`predictions-group-${to}-actions`);
    return;
  }
  if (picked === "remove") {
    const latestGroup = latestGroups[index];
    if (!latestGroup) return;
    const signature = latestGroup.join("\0");
    if (latestGroup.length > 1) {
      const confirmed = await ctx.host.dialogs.confirm({
        title: `Remove Group ${index + 1}?`,
        body: `This removes ${latestGroup.length} models from the draft. Nothing changes until you save.`,
        confirmLabel: "Remove group",
        destructive: true
      });
      if (!confirmed || ctx.editor() !== ed || ctx.locked()) return;
    }
    const afterConfirmGroups = readDraftGroups(ctx.state()?.fields);
    if (afterConfirmGroups[index]?.join("\0") !== signature) return;
    const next = afterConfirmGroups.filter((_, position) => position !== index);
    setGroups(ctx, next);
    afterRemoval(ctx, index, next);
  }
}
async function openEntryActionsMenu(ctx, index, entry, selector, catalog) {
  const ed = ctx.editor();
  const currentGroups = readDraftGroups(ctx.state()?.fields);
  const group = currentGroups[index];
  if (!ed || !group || group[entry] !== selector || ctx.locked()) return;
  const picked = await ctx.host.menu({
    anchorKey: `predictions-entry-${index}-${entry}-actions`,
    label: actionMenuName(selector, index, entry, catalog),
    items: [
      { id: "up", label: "Move up", disabled: entry === 0 },
      { id: "down", label: "Move down", disabled: entry === group.length - 1 },
      { separator: true },
      { id: "remove", label: "Remove", icon: "outline-trash" }
    ]
  });
  if (!picked || ctx.editor() !== ed || ctx.locked()) return;
  const latestGroups = readDraftGroups(ctx.state()?.fields);
  const latestGroup = latestGroups[index];
  if (!latestGroup || latestGroup[entry] !== selector) return;
  if (picked === "up" || picked === "down") {
    const to = picked === "up" ? entry - 1 : entry + 1;
    if (to < 0 || to >= latestGroup.length) return;
    const next = latestGroups.map((items) => [...items]);
    next[index] = swap(next[index], entry, to);
    setGroups(ctx, next);
    ctx.host.layout.focus(`predictions-entry-${index}-${to}-actions`);
    return;
  }
  if (picked === "remove") {
    const next = latestGroups.map((items) => [...items]);
    next[index].splice(entry, 1);
    const kept = next.filter((items) => items.length);
    setGroups(ctx, kept);
    if (next[index].length) {
      const target = Math.min(entry, next[index].length - 1);
      ctx.host.layout.focus(`predictions-entry-${index}-${target}-actions`);
    } else {
      afterRemoval(ctx, index, kept);
    }
  }
}
function warningRow(ui, message) {
  return ui.row({ gap: 6, align: "start" }, [
    ui.icon("outline-hexagonal-warning", { size: 14, tone: "warning" }),
    ui.text(message, { size: 12, color: "status-warning", wrap: true, shrink: true })
  ]);
}
function modelSections(ctx) {
  const currentState = ctx.state();
  if (!currentState?.snapshot) return [];
  const ui = ctx.host.ui;
  const isLocked = ctx.locked();
  const groups = readDraftGroups(currentState.fields);
  const catalog = currentState.snapshot.catalog;
  const modelsControls = groups.length === 0 ? ui.row({ gap: 8, wrap: true, justify: "end" }, [
    ui.button({
      key: "predictions-models-add-model",
      text: "Add a model",
      size: "small",
      variant: "contrast",
      disabled: isLocked,
      onPress: press(ctx, () => addModel(ctx, "new"))
    }),
    ui.button({
      key: "predictions-models-add-pattern",
      text: "Add model pattern",
      size: "small",
      variant: "neutral",
      disabled: isLocked,
      onPress: () => {
        const ed = ctx.editor();
        openPatternDialog(ctx, { onDone: (selector) => addTo(ctx, ed, "new", selector) });
      }
    })
  ]) : ui.row({ gap: 8, wrap: true, justify: "end" }, [
    ui.button({
      key: "predictions-models-add-group",
      text: "Add group",
      icon: "plus",
      size: "small",
      variant: "neutral",
      menuTrigger: true,
      disabled: isLocked,
      onPress: press(ctx, () => openAddMenu(ctx, "predictions-models-add-group", "Add group", "new"))
    }),
    ui.iconButton({
      key: "predictions-models-refresh",
      icon: "refresh",
      label: "Refresh matches",
      help: "Refresh matches",
      size: "small",
      variant: "ghost-muted",
      disabled: isLocked || Boolean(currentState.previewing),
      onPress: press(ctx, () => ctx.editor()?.preview())
    })
  ]);
  const modelsRowControl = currentState.previewError ? ui.col({ gap: 4, align: "end" }, [
    modelsControls,
    ui.text(currentState.previewError, { role: "status", size: 12, color: "text-weak", wrap: true })
  ]) : modelsControls;
  const modelsDescription = groups.length === 0 ? `Add a model or a model pattern to start predicting.
${setupText.order}
${setupText.cost}` : `${setupText.order}
${setupText.cost}`;
  const sections = [
    ui.settingsList({ title: "Models" }, [
      ui.settingsRow(
        {
          id: "predictions-models",
          title: groups.length === 0 ? "No models configured" : "Fallback order",
          description: modelsDescription
        },
        modelsRowControl
      )
    ])
  ];
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index];
    const count = currentState.preview?.groups[index]?.candidates.length;
    const summaryTitle = count === void 0 ? currentState.previewError ? "Match count unavailable" : "Counting matches\u2026" : `${count} ${count === 1 ? "model matches" : "models match"} now`;
    const groupIssues = issuesFor(currentState, index);
    const groupControls = ui.row({ gap: 8, wrap: true, justify: "end" }, [
      ui.button({
        key: `predictions-group-${index}-add`,
        text: `Add to Group ${index + 1}`,
        icon: "plus",
        size: "small",
        variant: "neutral",
        menuTrigger: true,
        disabled: isLocked,
        onPress: press(ctx, () => openAddMenu(ctx, `predictions-group-${index}-add`, `Add to Group ${index + 1}`, index))
      }),
      ui.iconButton({
        key: `predictions-group-${index}-actions`,
        icon: "outline-dots",
        label: `Group ${index + 1} actions`,
        size: "small",
        variant: "ghost",
        menuTrigger: true,
        disabled: isLocked,
        onPress: press(ctx, () => openGroupActionsMenu(ctx, index))
      })
    ]);
    const rows = [
      ui.settingsRow(
        {
          id: `predictions-group-${index}`,
          title: summaryTitle
        },
        groupIssues.length ? ui.col({ gap: 4, align: "end" }, [groupControls, ...groupIssues.map((issue) => warningRow(ui, issue.message))]) : groupControls
      )
    ];
    for (let entry = 0; entry < group.length; entry++) {
      const selector = group[entry];
      const entryIssues = issuesFor(currentState, index, entry);
      const entryControls = ui.row({ gap: 8, wrap: true, justify: "end" }, [
        ui.button({
          key: `predictions-entry-${index}-${entry}-edit`,
          text: "Edit",
          label: editName(selector, index, entry, catalog),
          size: "small",
          variant: "neutral",
          disabled: isLocked,
          onPress: press(ctx, () => editEntry(ctx, index, entry))
        }),
        ui.iconButton({
          key: `predictions-entry-${index}-${entry}-actions`,
          icon: "outline-dots",
          label: actionMenuName(selector, index, entry, catalog),
          size: "small",
          variant: "ghost",
          menuTrigger: true,
          disabled: isLocked,
          onPress: press(ctx, () => openEntryActionsMenu(ctx, index, entry, selector, catalog))
        })
      ]);
      rows.push(
        ui.settingsRow(
          {
            id: `predictions-entry-${index}-${entry}`,
            title: `${entry + 1}. ${display(selector, catalog)}`,
            ...entryDetail(selector, catalog) !== void 0 ? { description: entryDetail(selector, catalog) } : {}
          },
          entryIssues.length ? ui.col({ gap: 4, align: "end" }, [entryControls, ...entryIssues.map((issue) => warningRow(ui, issue.message))]) : entryControls
        )
      );
    }
    sections.push(
      ui.settingsList(
        { title: `Group ${index + 1} \u2014 ${index === 0 ? "Tried first" : `If Group ${index} fails`}` },
        rows
      )
    );
  }
  return sections;
}
function patternDialog(ctx, data) {
  const state = getPatternState(ctx.host);
  state.signal.version();
  const editing = typeof data.initial === "string";
  const trimmed = state.editor.text().trim();
  const problem = trimmed ? validateSettings({ models: [[trimmed]] })[0]?.message : void 0;
  const submit = () => {
    const text = state.editor.text().trim();
    if (!text) return;
    if (validateSettings({ models: [[text]] })[0]?.message) return;
    const liveSession = state.session && state.session.id === data.sessionId ? state.session : void 0;
    ctx.host.dialogs.close();
    liveSession?.onDone(text);
  };
  const ui = ctx.host.ui;
  return ui.col({ w: "full", pad: 16, gap: 12 }, [
    ui.dialogHeader({
      title: editing ? "Edit model pattern" : "Add a model pattern",
      description: "Use provider/model-pattern, such as provider/family-*, with an optional #variant. Patterns stay patterns and are matched against current models."
    }),
    ui.col({ gap: 8 }, [
      ui.field({
        editor: state.editor,
        label: "Model pattern",
        placeholder: "provider/model-*",
        invalid: Boolean(problem),
        onSubmit: submit
      }),
      problem ? ui.text(problem, { role: "alert", size: 12, color: "status-danger", wrap: true }) : void 0
    ]),
    ui.row({ justify: "end", gap: 8 }, [
      ui.button({
        text: "Cancel",
        size: "small",
        variant: "neutral",
        onPress: () => ctx.host.dialogs.close()
      }),
      ui.button({
        text: editing ? "Save pattern" : "Add pattern",
        size: "small",
        variant: "contrast",
        disabled: !trimmed || Boolean(problem),
        onPress: submit
      })
    ])
  ]);
}

// src/setup-gui.ts
var setupEntries = [
  { id: "predictions-enabled", title: "Enable Predictions", description: "Turn next-prompt predictions on or off", keywords: "enabled switch" },
  { id: "predictions-automatic", title: "Predict After Replies", description: "Predict automatically after each reply", keywords: "automatic after replies" },
  { id: "predictions-escalation", title: "Escalation Mode", description: "What happens when a model gives no suggestion", keywords: "escalation second opinion" },
  { id: "predictions-models", title: "Models", description: "Ordered groups of prediction models", keywords: "models groups fallback variant reasoning pattern" },
  { id: "predictions-advanced-timeout", title: "Timeout per model", description: "Milliseconds before a model attempt is abandoned", keywords: "timeout milliseconds" },
  { id: "predictions-advanced-context", title: "Recent interactions", description: "How many recent interactions predictions read", keywords: "context turns interactions" },
  { id: "predictions-advanced-github", title: "Include GitHub PR context", description: "Send linked pull request metadata to prediction providers", keywords: "github pull request pr private" },
  { id: "predictions-advanced-debug", title: "Debug notices", description: "Show safe progress and failure notices", keywords: "debug notices" }
];
var escalationOptions = [
  { value: "off", label: "Off" },
  { value: "manual", label: "Manually" },
  { value: "automatic", label: "Automatically once after no suggestion" }
];
var turnOptions = ["1", "2", "3", "4", "5"].map((value) => ({ value, label: value }));
var readOnlyRetryMs = 2500;
var renderGapReloadMs = 5e3;
var saveReloadCooldownMs = 2e3;
var visitDedupeMs = 1e3;
var serverLabel = (value) => value.local ? "this computer" : value.server;
var targetKey = (value) => JSON.stringify([value.server, value.directory]);
function saveMessage(value) {
  if (!value) return void 0;
  if (value.error) return `${value.error} If this persists, update the Predictions plugin on both this client and the server.`;
  const result = value.lastSave;
  if (!result) return value.issues.find((issue) => issue.severity === "error")?.message;
  if (result.kind === "saved") return "Saved. The new settings are active.";
  if (result.kind === "saved_not_active") return "Saved on disk, but activation is not verified. Reopen settings to check the active values.";
  if (result.kind === "invalid") return result.issues.find((issue) => issue.field === "contextFile")?.message ?? "Fix the highlighted settings before saving.";
  return result.message;
}
function registerSetupGUI(host, register, target, openStatus, onInvalidate, onVisit) {
  let disposed = false;
  let advanced = false;
  let lastTargetProp;
  let lastTargetSignature = "";
  let syncingTimeout = false;
  let lastRenderAt;
  let lastLoadAt;
  let lastSaveAt;
  let gapReloadTimer;
  let pinned;
  const signal = host.signal();
  const timeoutEditor = host.editor(String(defaultTimeoutMs));
  const timers = /* @__PURE__ */ new Set();
  const later = (run, delay) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!disposed) run();
    }, delay);
    timers.add(timer);
    return timer;
  };
  const clearGapReload = () => {
    if (!gapReloadTimer) return;
    clearTimeout(gapReloadTimer);
    timers.delete(gapReloadTimer);
    gapReloadTimer = void 0;
  };
  const refresh = () => {
    if (!disposed) signal.fire();
  };
  const serverListed = (server) => host.servers.list().some((item) => item.key === server);
  const setTimeoutField = (next) => {
    if (timeoutEditor.text() === next) return;
    syncingTimeout = true;
    try {
      timeoutEditor.set(next);
    } finally {
      syncingTimeout = false;
    }
    refresh();
  };
  const syncTimeoutFromState = () => {
    const value = pinned?.editor.state();
    if (!value) return;
    const next = String(value.fields.timeoutMs ?? defaultTimeoutMs);
    setTimeoutField(next);
  };
  const loadEditor = (editor, initial = false) => {
    if (disposed || pinned?.editor !== editor) return;
    clearGapReload();
    lastLoadAt = Date.now();
    const entry = pinned;
    entry.failedWithoutServer = !serverListed(entry.target.server);
    void editor.load().then(() => {
      if (disposed || pinned?.editor !== editor) return;
      const s = editor.state();
      if (!s.error && s.snapshot) entry.failedWithoutServer = false;
      else if (s.error && !serverListed(entry.target.server)) entry.failedWithoutServer = true;
      if (!s.dirty) syncTimeoutFromState();
      if (initial && s.snapshot && !s.snapshot.writable) {
        later(() => {
          if (pinned?.editor === editor && !editor.state().dirty) void loadEditor(editor);
        }, readOnlyRetryMs);
      }
    });
  };
  const refreshCleanDraft = () => {
    if (disposed || !pinned) return;
    const s = pinned.editor.state();
    if (s.dirty || !s.snapshot || s.loading || s.saving) return;
    if (lastSaveAt !== void 0 && Date.now() - lastSaveAt < saveReloadCooldownMs) return;
    loadEditor(pinned.editor);
  };
  const onEditorChanged = () => {
    if (disposed) return;
    const next = target();
    if (next && pinned && pinned.key !== targetKey(next) && !pinned.editor.state().dirty && !pinned.editor.state().saving) {
      pinned.editor.dispose();
      open(next);
      return;
    }
    syncModelPreview(pageCtx);
    signal.fire();
  };
  const open = (value) => {
    if (disposed) return;
    const editor = createSetupEditor(createGUISetupAPI(host, { server: value.server, directory: value.directory }), onEditorChanged);
    pinned = { key: targetKey(value), target: value, editor, failedWithoutServer: false };
    lastTargetSignature = `${value.server}\0${value.directory}\0${value.local}`;
    lastSaveAt = void 0;
    setTimeoutField(String(defaultTimeoutMs));
    loadEditor(editor, true);
  };
  const syncTarget = (fromServers = false) => {
    if (disposed) return;
    const next = target();
    let changed = false;
    if (next) {
      if (!pinned) {
        open(next);
        return;
      }
      if (pinned.key !== targetKey(next) && !pinned.editor.state().dirty && !pinned.editor.state().saving) {
        pinned.editor.dispose();
        open(next);
        return;
      }
      if (pinned.key === targetKey(next) && pinned.target.local !== next.local) {
        pinned.target = next;
        changed = true;
      }
      const pinnedState = pinned.editor.state();
      if (fromServers && pinned.failedWithoutServer && !pinnedState.loading && serverListed(pinned.target.server)) {
        pinned.failedWithoutServer = false;
        if (!pinnedState.snapshot && !pinnedState.dirty && !pinnedState.saving) {
          loadEditor(pinned.editor);
          return;
        }
      }
      if (fromServers) changed = true;
    }
    const nextSignature = next ? `${next.server}\0${next.directory}\0${next.local}` : "";
    if (nextSignature !== lastTargetSignature) {
      lastTargetSignature = nextSignature;
      changed = true;
    }
    if (changed) signal.fire();
  };
  const current = () => pinned?.editor;
  const state = () => pinned?.editor.state();
  const readOnly = () => {
    const value = state();
    return !value?.snapshot || !value.snapshot.writable;
  };
  const locked = () => readOnly() || !!state()?.saving || !!state()?.loading;
  const switching = () => {
    const next = target();
    return !!pinned && !!next && pinned.target.server !== next.server ? next : void 0;
  };
  const edit = (patch) => {
    try {
      current()?.change(patch);
    } catch {
    }
  };
  const pageCtx = {
    host,
    editor: current,
    state,
    locked,
    readOnly,
    pinned: () => pinned?.target,
    refresh,
    openPattern: (data) => host.dialogs.open("predictions-pattern", data)
  };
  const offs = [
    timeoutEditor.onChange((value) => {
      if (syncingTimeout || disposed) return;
      const trimmed = value.trim();
      edit({ timeoutMs: /^[0-9]+$/.test(trimmed) ? Number(trimmed) : null });
    }),
    host.sessions.onRouted(() => syncTarget(false)),
    host.servers.onChanged(() => syncTarget(true)),
    ...onInvalidate ? [
      onInvalidate((reason) => {
        const prevPinned = pinned;
        syncTarget(false);
        if (pinned === prevPinned && (reason === "config.updated" || reason === "plugin.updated")) {
          refreshCleanDraft();
        }
      })
    ] : [],
    ...onVisit ? [onVisit(refreshCleanDraft)] : []
  ];
  syncTarget(false);
  register.dialog({
    id: "predictions-pattern",
    title: "Model pattern",
    render: (data) => patternDialog(pageCtx, data)
  });
  register.page({
    id: "predictions",
    title: "Predictions",
    icon: "comment",
    entries: [
      { id: "predictions", title: "Predictions Setup", description: "Configure prediction models and behavior", keywords: "predictions setup settings" },
      ...setupEntries
    ],
    render(view, props) {
      if (props.target !== lastTargetProp) {
        lastTargetProp = props.target;
        if (props.target?.startsWith("predictions-advanced")) advanced = true;
      }
      const now = Date.now();
      const resumedAfterGap = lastRenderAt !== void 0 && now - lastRenderAt >= renderGapReloadMs && (lastLoadAt === void 0 || now - lastLoadAt >= visitDedupeMs);
      lastRenderAt = now;
      if (resumedAfterGap && !gapReloadTimer) {
        gapReloadTimer = later(() => {
          gapReloadTimer = void 0;
          refreshCleanDraft();
        }, 0);
      }
      const nextTarget = target();
      const listed = pinned ? serverListed(pinned.target.server) : true;
      const memoVersion = `${signal.version()}:${advanced ? 1 : 0}:${pinned?.key ?? ""}:${listed ? 1 : 0}:${nextTarget ? `${nextTarget.server}:${nextTarget.directory}:${nextTarget.local}` : ""}`;
      return view.Memo("predictions-settings-page", memoVersion, () => {
        const ui = host.ui;
        const currentState = state();
        const fields = currentState?.fields ?? {};
        const flag = (name, fallback) => typeof fields[name] === "boolean" ? fields[name] : fallback;
        const isReadOnly = readOnly();
        const isLocked = locked();
        const switchTarget = switching();
        const pageDescription = pinned ? `User prediction preferences on ${serverLabel(pinned.target)}. ${setupText.scope}` : "Connect to an OpenCode server to review prediction settings.";
        const children = [
          ui.row({ w: "full", align: "center", justify: "between", gap: 12, wrap: true }, [
            ui.text(pageDescription, { size: 13, color: "text-weak", wrap: true, grow: 1, shrink: true }),
            ui.button({
              text: "Prediction status and preview",
              size: "small",
              variant: "neutral",
              onPress: () => openStatus()
            })
          ])
        ];
        if (switchTarget) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-switch",
                  title: `Switch to ${serverLabel(switchTarget)}`,
                  description: currentState?.dirty ? "This page has unsaved changes for another server. Switching discards them." : "The selected server changed."
                },
                ui.button({
                  text: "Switch server",
                  size: "small",
                  variant: "neutral",
                  disabled: !!currentState?.saving,
                  onPress: press(pageCtx, async () => {
                    const next = switching();
                    if (!next || !pinned) return;
                    const pinnedKey = pinned.key;
                    if (state()?.dirty) {
                      const confirmed = await host.dialogs.confirm({
                        title: "Discard unsaved prediction settings?",
                        body: `Your changes apply to ${serverLabel(pinned.target)} and will be discarded.`,
                        confirmLabel: "Discard and switch",
                        destructive: true
                      });
                      if (!confirmed || disposed) return;
                      const latest = switching();
                      if (!latest || pinned?.key !== pinnedKey || targetKey(latest) !== targetKey(next)) return;
                    }
                    if (disposed) return;
                    pinned?.editor.dispose();
                    open(next);
                  })
                })
              )
            ])
          );
        }
        const missingServerError = !!pinned && !!currentState?.error && (pinned.failedWithoutServer || !serverListed(pinned.target.server));
        if (!pinned || !currentState?.loading && (missingServerError || !currentState?.snapshot && !currentState?.error)) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow({
                id: "predictions-unavailable",
                title: "Settings are not connected",
                description: "Open a project or connect to an OpenCode server to edit prediction settings."
              })
            ])
          );
        }
        if (currentState?.loading) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow({ id: "predictions-loading", title: "Loading settings" }, ui.loader({}))
            ])
          );
        }
        if (currentState?.error && !missingServerError) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-error",
                  role: "alert",
                  title: "Settings are unavailable",
                  description: saveMessage(currentState)
                },
                ui.button({
                  text: "Try again",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    if (pinned) loadEditor(pinned.editor);
                  }
                })
              )
            ])
          );
        }
        if (currentState?.snapshot && !currentState.snapshot.writable) {
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-readonly",
                  title: "Read-only",
                  description: `${currentState.snapshot.reason ?? "This configuration cannot be edited here."} Current values are shown; edit the configuration file manually to change them.`
                },
                ui.button({
                  text: "Check again",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    if (pinned) loadEditor(pinned.editor);
                  }
                })
              )
            ])
          );
        }
        if (currentState?.snapshot) {
          children.push(
            ui.settingsList({ title: "Behavior" }, [
              ui.settingsRow(
                {
                  id: "predictions-enabled",
                  title: "Enable Predictions",
                  description: "Suggest a next prompt after a completed reply."
                },
                ui.switch({
                  label: "Enable Predictions",
                  checked: flag("enabled", true),
                  disabled: isLocked,
                  onChange: (event) => edit({ enabled: Boolean(event.checked) })
                })
              ),
              ui.settingsRow(
                {
                  id: "predictions-automatic",
                  title: "Predict After Replies",
                  description: "Predict automatically after each reply. When off, request predictions manually."
                },
                ui.switch({
                  label: "Predict After Replies",
                  checked: flag("automatic", true),
                  disabled: isLocked,
                  onChange: (event) => edit({ automatic: Boolean(event.checked) })
                })
              ),
              ui.settingsRow(
                {
                  id: "predictions-escalation",
                  title: "Escalation Mode",
                  description: setupText.escalation
                },
                ui.select({
                  label: "Escalation Mode",
                  options: escalationOptions,
                  value: typeof fields.escalation === "string" ? fields.escalation : "manual",
                  disabled: isLocked,
                  onChange: (event) => {
                    if (typeof event.value === "string") edit({ escalation: event.value });
                  }
                })
              )
            ])
          );
          if (!flag("enabled", true)) {
            children.push(ui.text(setupText.disabled, { size: 12, color: "text-weak", wrap: true }));
          }
          for (const section of modelSections(pageCtx)) {
            if (section) children.push(section);
          }
          const timeoutError = currentState.issues.find((issue) => issue.field === "timeoutMs" && issue.severity === "error")?.message;
          children.push(
            ui.settingsList({ title: "Advanced" }, [
              ui.settingsRow(
                {
                  id: "predictions-advanced",
                  title: "Advanced settings",
                  description: "Timeout, recent interactions, context sources and debug notices."
                },
                ui.button({
                  text: advanced ? "Hide advanced settings" : "Show advanced settings",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    advanced = !advanced;
                    refresh();
                  }
                })
              ),
              ...advanced ? [
                ui.settingsRow(
                  {
                    id: "predictions-advanced-timeout",
                    title: "Timeout per model",
                    description: `Milliseconds, a whole number from 1 to 2147483647. Default ${defaultTimeoutMs}.`
                  },
                  ui.col({ gap: 4, align: "end" }, [
                    ui.field({
                      editor: timeoutEditor,
                      label: "Timeout per model",
                      size: "small",
                      disabled: isLocked,
                      invalid: !!timeoutError
                    }),
                    timeoutError ? ui.text(timeoutError, { role: "alert", size: 12, color: "status-danger", wrap: true }) : void 0
                  ])
                ),
                ui.settingsRow(
                  {
                    id: "predictions-advanced-context",
                    title: "Recent interactions",
                    description: "How many recent interactions predictions read, 1 to 5. Default 3."
                  },
                  ui.select({
                    label: "Recent interactions",
                    options: turnOptions,
                    value: String(fields.contextTurns ?? 3),
                    disabled: isLocked,
                    onChange: (event) => {
                      if (typeof event.value === "string") edit({ contextTurns: Number(event.value) });
                    }
                  })
                ),
                contextFileRow(pageCtx),
                ui.settingsRow(
                  {
                    id: "predictions-advanced-github",
                    title: "Include GitHub PR context",
                    description: setupText.github
                  },
                  ui.switch({
                    label: "Include GitHub PR context",
                    checked: flag("includeGithubPRContext", false),
                    disabled: isLocked,
                    onChange: (event) => edit({ includeGithubPRContext: Boolean(event.checked) })
                  })
                ),
                ui.settingsRow(
                  {
                    id: "predictions-advanced-debug",
                    title: "Debug notices",
                    description: "Show safe progress and failure notices, never raw provider errors."
                  },
                  ui.switch({
                    label: "Debug notices",
                    checked: flag("debug", false),
                    disabled: isLocked,
                    onChange: (event) => edit({ debug: Boolean(event.checked) })
                  })
                )
              ] : []
            ])
          );
          const hasSavedOverrides = Object.keys(currentState.snapshot.overrides ?? {}).length > 0;
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-reset",
                  title: "Reset to defaults",
                  description: hasSavedOverrides ? "Replace every setting on this page with its default. Nothing changes until you save." : "Every setting already uses its default."
                },
                ui.button({
                  text: "Reset to defaults",
                  size: "small",
                  variant: "neutral",
                  disabled: isLocked || !hasSavedOverrides,
                  onPress: press(pageCtx, async () => {
                    if (state()?.dirty && !await host.dialogs.confirm({
                      title: "Replace unsaved prediction settings?",
                      body: "This replaces your draft with defaults. Save to apply the reset.",
                      confirmLabel: "Reset to defaults"
                    })) {
                      return;
                    }
                    const ed = current();
                    if (!ed) return;
                    ed.resetPreferences();
                    syncTimeoutFromState();
                  })
                })
              )
            ])
          );
          const statusText = saveMessage(currentState);
          children.push(
            ui.settingsList({}, [
              ui.settingsRow(
                {
                  id: "predictions-save",
                  title: "Save changes",
                  description: setupText.warning
                },
                ui.row({ gap: 8, wrap: true, justify: "end" }, [
                  currentState.blocked ? ui.button({
                    text: "Reload settings",
                    size: "small",
                    variant: "neutral",
                    disabled: !!currentState.saving,
                    onPress: press(pageCtx, async () => {
                      if (state()?.dirty && !await host.dialogs.confirm({
                        title: "Discard unsaved prediction settings?",
                        body: "Reloading shows the saved settings and discards your unsaved changes.",
                        confirmLabel: "Reload and discard",
                        destructive: true
                      })) {
                        return;
                      }
                      if (pinned) loadEditor(pinned.editor);
                    })
                  }) : void 0,
                  ui.button({
                    text: "Discard changes",
                    size: "small",
                    variant: "neutral",
                    disabled: !currentState.dirty || !!currentState.saving,
                    onPress: () => {
                      current()?.discard();
                      syncTimeoutFromState();
                    }
                  }),
                  ui.button({
                    text: currentState.saving ? "Saving\u2026" : "Save changes",
                    size: "small",
                    variant: "contrast",
                    disabled: isReadOnly || !currentState.dirty || !!currentState.saving || blocksSave(currentState.issues),
                    onPress: press(pageCtx, async () => {
                      const ed = current();
                      if (!ed) return;
                      const result = await ed.save();
                      if (pinned?.editor === ed && (result.kind === "saved" || result.kind === "saved_not_active")) {
                        lastSaveAt = Date.now();
                      }
                      if (!disposed && !state()?.dirty) syncTimeoutFromState();
                    })
                  })
                ])
              )
            ])
          );
          if (statusText) {
            children.push(ui.text(statusText, { role: "status", size: 12, color: "text-weak", wrap: true }));
          }
        }
        return ui.col({ w: "full", gap: 16 }, children);
      });
    }
  });
  return () => {
    if (disposed) return;
    disposed = true;
    gapReloadTimer = void 0;
    for (const off2 of offs) off2();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    cancelModelPreview(pageCtx);
    pinned?.editor.dispose();
    pinned = void 0;
  };
}

// src/desktop-plugin.ts
var statusDialogID = "prediction-status";
var statusDialogTitle = "Prediction status and preview";
var requestShortcutCommandID = "opencode-predictions.request-shortcut";
var toastDurationSeconds = 8;
function startDesktopPlugin(host, register) {
  let disposed = false;
  let eventSuppress = false;
  let statusTechnical = false;
  let errorToast;
  const sessionHost = {
    ...host,
    server: {
      ...host.server,
      onEvent: (prefix2, server, fn) => host.server.onEvent(prefix2, server, (event) => {
        const prev = eventSuppress;
        if (event.type === "config.updated" || event.type === "plugin.updated") {
          eventSuppress = true;
        }
        try {
          fn(event);
        } finally {
          eventSuppress = prev;
        }
      })
    }
  };
  const adapter = createDesktopAdapter(host);
  const sessionState = createSessionState(sessionHost);
  const statusSignal = host.signal();
  const box = host.memory("prediction-lifecycle", { mounted: false, suppressed: [] });
  const memoryState = {
    get mounted() {
      return box.get().mounted;
    },
    get suppressed() {
      return box.get().suppressed;
    },
    get current() {
      return box.get().current;
    }
  };
  const memory = [
    memoryState,
    (mutate) => {
      const current = box.get();
      const copy = {
        mounted: current.mounted,
        suppressed: [...current.suppressed],
        ...current.current !== void 0 ? { current: current.current } : {}
      };
      mutate(copy);
      box.set(copy);
    }
  ];
  const visitListeners = /* @__PURE__ */ new Set();
  const onSetupVisit = (fn) => {
    visitListeners.add(fn);
    return () => visitListeners.delete(fn);
  };
  const openPredictionsSettings = () => {
    if (disposed) return;
    for (const fn of [...visitListeners]) fn();
    host.layout.openSettings("predictions");
  };
  const clearNotice = () => {
    errorToast?.dismiss();
    errorToast = void 0;
  };
  const client = startClient({
    memory,
    scope: () => sessionState.scope(),
    randomID: () => host.system.randomID(),
    state: () => sessionState.state(adapter.read(), adapter.eligible()),
    status: async (signal) => {
      const target = sessionState.target();
      if (!target) throw new Error("No location selected");
      return await callRpc(host, "status", {}, {
        server: target.server,
        directory: target.directory,
        signal
      });
    },
    predict: async (state, requestID, signal, notice, manual, escalation) => {
      const routed = host.sessions.routed();
      const target = sessionState.target();
      if (!routed || !target || routed.id !== state.sessionID || routed.serverId !== target.server || routed.directory !== target.directory) {
        return { reason: "stale" };
      }
      const stop = onProgress(host, target.server, (data) => {
        if (data.requestID === requestID && data.sessionID === state.sessionID) {
          notice(data.message, data.notice, data.modelName);
        }
      });
      try {
        return await callRpc(
          host,
          "predict",
          {
            sessionID: state.sessionID,
            completion: state.completion,
            requestID,
            ...manual ? { manual: true } : {},
            ...escalation ? { escalation } : {}
          },
          { server: target.server, directory: target.directory, signal }
        );
      } finally {
        stop();
      }
    },
    paint: (text) => adapter.paint(text),
    hint: (available) => {
      const keys = available && sessionState.replyCompleted() ? host.keybind(requestShortcutCommandID) : void 0;
      adapter.hint(keys);
    },
    insert: (text) => adapter.insert(text),
    communicate: (value) => adapter.communicate(value),
    focus: () => host.composer.focus(),
    show: (notice) => {
      if (disposed) return;
      const actionable = notice.severity !== "info";
      if (actionable) clearNotice();
      const toast = host.toast({
        title: notice.title,
        description: notice.message,
        variant: notice.severity === "error" ? "error" : "default",
        persistent: !!notice.persistent,
        duration: toastDurationSeconds,
        ...actionable ? {
          actions: [
            configurationNotice(notice) ? { label: "Open Predictions Setup", run: openPredictionsSettings } : { label: "Open prediction status", run: () => {
              void client.status();
            } }
          ]
        } : {}
      });
      if (actionable) errorToast = toast;
    },
    clearNotice,
    openStatus: (view) => {
      if (disposed) return;
      statusTechnical = false;
      host.dialogs.open(statusDialogID, { summary: view.summary, details: view.details });
    },
    diagnostics: () => ({
      host: "Desktop",
      hostVersion: host.app.version,
      clientVersion: pluginVersion,
      feedbackRevision,
      composerEligible: adapter.eligible()
    })
  });
  const stopInvalidate = sessionState.onInvalidate(() => {
    if (disposed) return;
    client.invalidate(eventSuppress ? { suppressAutomatic: true } : void 0);
  });
  const stopSetup = registerSetupGUI(
    host,
    register,
    () => sessionState.target(),
    () => {
      if (!disposed) void client.status();
    },
    sessionState.onInvalidate,
    onSetupVisit
  );
  register.dialog({
    id: statusDialogID,
    title: statusDialogTitle,
    render: (data) => {
      statusSignal.version();
      const summary = typeof data.summary === "string" ? data.summary : "";
      const details = typeof data.details === "string" ? data.details : "";
      const ui = host.ui;
      return ui.col({ w: "full", h: "full", pad: 16, gap: 12 }, [
        ui.dialogHeader({ title: statusDialogTitle }),
        ui.col({ grow: 1, minH: 0, shrink: true, scrollY: true }, [
          ui.text(statusTechnical ? details : summary, { wrap: true, selectable: true, size: 13 })
        ]),
        ui.row({ justify: "end", gap: 8 }, [
          ui.button({ text: "Close", variant: "ghost", onPress: () => host.dialogs.close() }),
          ui.button({
            text: "Predictions Setup",
            variant: "neutral",
            onPress: () => {
              host.dialogs.close();
              openPredictionsSettings();
            }
          }),
          ui.button({
            text: statusTechnical ? "Status summary" : "Technical details",
            variant: "contrast",
            onPress: () => {
              statusTechnical = !statusTechnical;
              statusSignal.fire();
            }
          })
        ])
      ]);
    }
  });
  const accept = () => !disposed && adapter.canAccept() && client.accept() ? void 0 : false;
  register.command({
    id: "accept",
    title: "Accept prompt prediction",
    bind: "tab",
    editable: true,
    hidden: true,
    run: accept
  });
  register.command({
    id: "accept-right",
    title: "Accept prompt prediction (Right Arrow)",
    bind: "right",
    editable: true,
    hidden: true,
    run: accept
  });
  register.command({
    id: "request",
    title: "Predict next prompt",
    group: "Predictions",
    run: () => {
      if (!disposed) client.request();
    }
  });
  register.command({
    id: "request-shortcut",
    title: "Predict next prompt",
    bind: "alt+shift+p",
    editable: true,
    hidden: true,
    run: () => disposed ? false : client.requestFromShortcut()
  });
  register.command({
    id: "status",
    title: "Prediction status and preview",
    group: "Predictions",
    run: () => {
      if (!disposed) return client.status();
    }
  });
  register.command({
    id: "setup",
    title: "Predictions Setup",
    group: "Predictions",
    keywords: "settings configure models",
    run: openPredictionsSettings
  });
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      stopSetup();
      visitListeners.clear();
      stopInvalidate();
      client.dispose();
      sessionState.dispose();
      adapter.dispose();
      clearNotice();
    }
  };
}

// src/gui.ts
var off = (conn) => () => conn.Disconnect();
function createHost(ctx) {
  const { Composer, Sessions, Servers, Server, Dialog, Menu, Toast, Layout, Commands, System, App, Store } = ctx.services;
  const editors = /* @__PURE__ */ new WeakMap();
  const rawUi = require("@opencode/ui");
  const ui = Object.create(rawUi);
  ui.field = (props) => {
    const rawEditor = props && typeof props === "object" && "editor" in props && props.editor && typeof props.editor === "object" ? editors.get(props.editor) : void 0;
    return rawUi.field(rawEditor ? { ...props, editor: rawEditor } : props);
  };
  return {
    composer: {
      active: () => Composer.Active(),
      focused: () => Composer.Focused(),
      composing: () => Composer.Composing(),
      pickerOpen: () => Boolean(Composer.Picker()),
      quotable: () => Composer.Quotable(),
      directory: () => Composer.Directory(),
      text: () => Composer.Text(),
      insertText: (text) => Composer.InsertText(text),
      focus: () => Composer.Focus(),
      ghost: (text, kind) => {
        if (text === void 0) Composer.ClearGhostText();
        else Composer.SetGhostText(text, { kind });
      },
      onText: (fn) => off(Composer.TextChanged.Connect(fn)),
      onFocus: (fn) => off(Composer.FocusChanged.Connect(fn))
    },
    sessions: {
      routed: () => Sessions.Routed() ?? void 0,
      onChanged: (fn) => off(Sessions.Changed.Connect(fn)),
      onRouted: (fn) => off(Sessions.RoutedChanged.Connect(() => fn()))
    },
    servers: {
      list: () => Servers.List(),
      onChanged: (fn) => off(Servers.Changed.Connect(fn))
    },
    server: {
      request: (method, path, body, options) => Server.RequestAsync(method, path, body, options),
      rpc: (rpcID2, method, input, options) => Server.RpcAsync(rpcID2, method, input, options),
      onEvent: (prefix2, server, fn) => off(Server.OnEvent(prefix2, { server }).Connect(fn))
    },
    run(work, signal) {
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise((resolve, reject) => {
        let settled = false;
        let aborted = false;
        let handle;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          aborted = true;
          signal.removeEventListener("abort", onAbort);
          if (handle) task.cancel(handle);
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        handle = task.spawn(async () => {
          try {
            const value = await work();
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          } catch (error) {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            reject(error);
          }
        });
        if (aborted) task.cancel(handle);
      });
    },
    dialogs: {
      anyOpen: () => Dialog.AnyOpen(),
      confirm: (spec) => Dialog.ConfirmAsync(spec),
      alert: (spec) => Dialog.AlertAsync(spec),
      select: async (spec) => await Dialog.SelectAsync(spec) ?? void 0,
      open: (id, data) => Dialog.Open(id, data),
      close: () => Dialog.Close()
    },
    async menu(spec) {
      const items = spec.items.map(
        (item) => "separator" in item ? { kind: "separator" } : {
          kind: "item",
          id: item.id,
          title: item.label,
          ...item.icon !== void 0 ? { icon: item.icon } : {},
          ...item.disabled !== void 0 ? { enabled: !item.disabled } : {}
        }
      );
      return await Menu.OpenAsync({ anchorKey: spec.anchorKey, label: spec.label, items }) ?? void 0;
    },
    toast(spec) {
      const handle = Toast.Show(spec);
      return { dismiss: () => handle.Dismiss() };
    },
    layout: {
      openSettings: (page) => Layout.OpenSettings(page),
      focus: (key) => Layout.Focus(key)
    },
    keybind: (commandID) => Commands.Keybind(commandID) ?? void 0,
    system: {
      randomID: () => System.RandomId(),
      reveal(path) {
        try {
          System.Reveal(path);
          return true;
        } catch {
          return false;
        }
      },
      openPath(path) {
        try {
          return System.OpenPath(path);
        } catch {
          return false;
        }
      },
      reducedMotion: () => App.ReducedMotion(),
      platform: App.Platform
    },
    app: {
      version: App.Version,
      announce: (message) => App.Announce(message)
    },
    memory(name, initial) {
      const store = Store.Memory(name, initial);
      return {
        get: () => store.Get(),
        set: (value) => store.Set(value)
      };
    },
    signal() {
      const s = ctx.CreateSignal();
      return {
        fire: () => s.Fire(),
        version: () => s.Version()
      };
    },
    editor(initial) {
      const ed = ctx.CreateEditor(initial);
      const handle = {
        text: () => ed.Text(),
        set: (text) => ed.SetText(text),
        onChange: (fn) => off(ed.Changed.Connect(fn))
      };
      editors.set(handle, ed);
      return handle;
    },
    ui
  };
}
var gui_default = import_plugin.default.defineWindow((ctx) => {
  const host = createHost(ctx);
  const app = startDesktopPlugin(host, {
    command: (spec) => ctx.AddCommand(spec),
    dialog: (spec) => ctx.AddDialog({
      id: spec.id,
      title: spec.title,
      size: "large",
      render: (_view, props) => spec.render(props.data ?? {})
    }),
    page: (spec) => ctx.AddSettingsPage({
      id: spec.id,
      title: spec.title,
      icon: spec.icon,
      entries: spec.entries,
      render: (view, props) => spec.render(view, props)
    })
  });
  ctx.Disposing.Connect(() => app.dispose());
});
module.exports = module.exports.default;
