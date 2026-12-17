import type { DesktopHost, HostResponse, Off, RequestOptions } from "./desktop-host.ts"

export const rpcID = "fcoouto.predictions"

const progressEventType = `rpc.${rpcID}.progress`

export class RpcError extends Error {
  type: string
  data?: unknown

  constructor(type: string, message: string, data?: unknown) {
    super(message)
    this.name = "RpcError"
    this.type = type
    if (data !== undefined) this.data = data
  }
}

export async function callRpc<T>(
  host: DesktopHost,
  method: string,
  input: unknown,
  options: { server: string; directory: string; signal: AbortSignal; timeoutSeconds?: number },
): Promise<T> {
  if (options.signal.aborted) throw options.signal.reason

  const requestOptions: RequestOptions = {
    server: options.server,
    directory: options.directory,
    ...(options.timeoutSeconds !== undefined ? { timeout: options.timeoutSeconds } : {}),
  }

  let response: HostResponse
  try {
    response = await host.run(() => host.server.rpc(rpcID, method, input, requestOptions), options.signal)
  } catch (error) {
    if (options.signal.aborted) throw options.signal.reason
    if (error instanceof RpcError) throw error
    throw new RpcError("rpc.unavailable", error instanceof Error ? error.message : String(error))
  }

  if (options.signal.aborted) throw options.signal.reason

  if (response.ok && response.json && typeof response.json === "object" && "output" in response.json) {
    return response.json.output as T
  }

  if (!response.ok && response.status !== 0 && response.json && typeof response.json === "object" && typeof response.json.type === "string") {
    const message = typeof response.json.message === "string"
      ? response.json.message
      : response.error || response.text || response.json.type
    throw new RpcError(response.json.type, message, response.json.data)
  }

  throw new RpcError("rpc.unavailable", response.error || response.text || `RPC failed with status ${response.status}`)
}

export function onProgress(
  host: DesktopHost,
  server: string,
  fn: (data: { requestID: string; sessionID: string; message: string; notice?: unknown; modelName?: string }) => void,
): Off {
  return host.server.onEvent(progressEventType, server, event => {
    if (event.type !== progressEventType || event.serverId !== server) return
    const data = event.data
    if (!data || typeof data !== "object") return
    if (typeof data.requestID !== "string" || typeof data.sessionID !== "string" || typeof data.message !== "string") return
    fn({
      requestID: data.requestID,
      sessionID: data.sessionID,
      message: data.message,
      ...(data.notice !== undefined ? { notice: data.notice } : {}),
      ...(typeof data.modelName === "string" ? { modelName: data.modelName } : {}),
    })
  })
}
