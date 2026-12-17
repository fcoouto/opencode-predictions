import type { DesktopHost } from "./adapters/desktop-host.ts"
import { callRpc } from "./adapters/desktop-rpc.ts"
import { abortable } from "./abort.ts"
import {
  readContextStatus,
  waitForSetupSnapshot,
  type ContextFileStatus,
  type SaveResult,
  type SetupAPI,
  type SetupPreview,
  type SetupSnapshot,
} from "./setup.ts"

const saveDeadlineMs = 12000
const saveTimeoutSeconds = 12

export function createGUISetupAPI(
  host: DesktopHost,
  target: { server: string; directory: string },
): SetupAPI {
  const pinned = { server: target.server, directory: target.directory }
  const ensureServer = () => {
    if (!host.servers.list().some(server => server.key === pinned.server)) {
      throw new Error("This setup target changed. Reopen settings.")
    }
  }

  return {
    async read(signal) {
      const snapshot = await waitForSetupSnapshot(async waitSignal => {
        ensureServer()
        try {
          return await callRpc<SetupSnapshot>(host, "settingsV2", {}, { ...pinned, signal: waitSignal })
        } finally {
          if (!waitSignal.aborted) ensureServer()
        }
      }, signal)
      ensureServer()
      return snapshot
    },
    async preview(fields, signal) {
      ensureServer()
      const result = await callRpc<SetupPreview>(host, "previewSettings", { fields }, { ...pinned, signal })
      ensureServer()
      return result
    },
    // A reply, or an old server's refusal, counts only while the pinned server is still present.
    contextStatus: async signal => await readContextStatus(async waitSignal => {
      ensureServer()
      try {
        return await callRpc<ContextFileStatus>(host, "contextFileStatus", {}, { ...pinned, signal: waitSignal })
      } finally {
        if (!waitSignal.aborted) ensureServer()
      }
    }, signal),
    async save(input, signal) {
      signal.throwIfAborted()
      ensureServer()
      const waiting = AbortSignal.any([signal, AbortSignal.timeout(saveDeadlineMs)])
      const result = await abortable(
        () => callRpc<SaveResult>(host, "saveSettings", input, { ...pinned, signal: waiting, timeoutSeconds: saveTimeoutSeconds }),
        waiting,
      )
      ensureServer()
      return result
    },
  }
}
