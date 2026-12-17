import metadata from "../package.json" with { type: "json" }
import type { ModelRef } from "./options.ts"
import type { Candidate } from "./models.ts"

export const pluginVersion = metadata.version
export const feedbackRevision = 1
// Configuration problems that Predictions Setup can fix; runtime failures keep the status action.
export const configurationNotice = (notice: { code: string }) => ["models_required", "invalid_options"].includes(notice.code)
export type Notice = { code: string; severity: "info" | "warning" | "error"; title: string; message: string; persistent?: boolean }
export type EscalationOffer = { token: string; group: number; model: ModelRef; name: string }
export type Reply = { text?: string; reason?: string; notice?: Notice; escalation?: EscalationOffer; modelName?: string }
export type QueueEntry = Candidate & { state: "ready" | "cooling" | "blocked"; reason?: string; retryAt?: number }
export type Status = { enabled: boolean; models?: string; contextFile?: string; includeGithubPRContext?: boolean; candidates?: QueueEntry[]; groups?: { selectors: string; candidates: QueueEntry[] }[]; automatic: boolean; escalation?: "off" | "manual" | "automatic"; debug: boolean; timeoutMs: number; contextTurns: number; version: string; warnings: string[]; reason?: string; lastOutcome?: string; lastLatencyMs?: number; pluginVersion?: string; feedbackRevision?: number }
export type StatusView = { summary: string; details: string }

export function reasonNotice(reason: string | undefined): Notice | undefined {
  if (!reason || ["cancelled", "stale", "escalation_refreshed"].includes(reason)) return
  const info: Record<string, [string, string]> = {
    disabled: ["Predictions are turned off", "Enable predictions in Predictions Setup."],
    no_suggestion: ["No suggestion for this response", "Continue typing your next prompt."],
    escalation_unavailable: ["This second opinion is no longer available", "The prediction context or available models changed. Request a fresh prediction."],
    context_unavailable: ["Prediction unavailable for this response.", "Continue typing your next prompt."],
    composer_unavailable: ["The prompt is not ready for a prediction", "Clear the prompt and close menus or pending input, then request a prediction."],
    location_unavailable: ["No prediction location selected", "Open a project or session, then open Prediction status and preview again."],
  }
  if (info[reason]) return { code: reason, severity: "info", title: info[reason][0], message: info[reason][1] }
  if (reason === "models_required") return { code: reason, severity: "error", title: "Predictions need a model", message: "Open Predictions Setup to choose a model.", persistent: true }
  if (reason === "model_unavailable") return { code: reason, severity: "error", title: "No prediction models match", message: "Check the provider, model pattern, and requested variant in Prediction status and preview. No model was called.", persistent: true }
  if (reason === "context_file_unavailable") return { code: reason, severity: "error", title: "Prediction context file could not be read", message: "Check contextFile in predictions.json and ensure the file is readable on the OpenCode server, then request a prediction again. No model was called." }
  if (reason === "context_file_too_large") return { code: reason, severity: "error", title: "Prediction context file is too large", message: "Reduce the contextFile contents to at most 8192 UTF-8 bytes, then request a prediction again. No model was called." }
  if (reason === "context_file_invalid") return { code: reason, severity: "error", title: "Prediction context file is not valid text", message: "Save contextFile as UTF-8 text without binary control characters, then request a prediction again. No model was called." }
  if (reason === "wrong_location") return { code: reason, severity: "error", title: "Prediction location changed", message: "Open the intended project and request a prediction again." }
  if (reason === "timeout") return { code: reason, severity: "error", title: "Prediction timed out", message: "The prediction did not finish within the configured timeout. Check model availability in Prediction status and preview before requesting again." }
  return { code: "service_unavailable", severity: "error", title: "Prediction service unavailable", message: "Predictions could not complete. Check the OpenCode service connection, then request a prediction again. Open Prediction status and preview for details." }
}

export function statusNotice(status: Status): Notice | undefined {
  if (status.reason === "no_models_eligible") {
    const candidates = status.candidates ?? []
    const retryAt = candidates.filter(model => model.state === "cooling" && Number.isFinite(model.retryAt)).map(model => model.retryAt!)
    const causes = [...new Set(candidates.map(model => model.reason).filter(Boolean))].slice(0, 3).join(" ")
    const recovery = retryAt.length
      ? `Earliest retry eligibility: ${new Date(Math.min(...retryAt)).toISOString()}. A new prediction request can try again afterward.`
      : "Check your provider connection, model access, and configuration. Blocked models remain blocked until the server plugin reloads."
    return { code: "models_unavailable", severity: "error", title: retryAt.length ? "Prediction models are temporarily paused" : "Prediction models are blocked", message: [causes, recovery].filter(Boolean).join(" "), persistent: !retryAt.length }
  }
  if (status.reason && status.reason !== "disabled") {
    if (["models_required", "model_unavailable", "service_unavailable"].includes(status.reason)) return reasonNotice(status.reason)
    // Validation messages describe field types, never the supplied option values.
    const validation = /^(Plugin options|enabled|automatic|debug|includeGithubPRContext|escalation|timeoutMs|contextTurns|contextFile|models|each models group) must /.test(status.reason) ? status.reason : "The service rejected these settings."
    return { code: "invalid_options", severity: "error", title: "Prediction settings are invalid", message: `${validation}. Open Predictions Setup or correct predictions.json on the server.`, persistent: true }
  }
  if (status.warnings.length) return { code: "options_warning", severity: "warning", title: "Some prediction settings were ignored", message: `${status.warnings.join(". ")}. Check predictions.json on the server.` }
}

export function formatStatus(status: Status | undefined, details: { lastNotice?: Notice; suggestion?: string; diagnostics?: Record<string, unknown>; currentNotice?: Notice }): StatusView {
  const notice = status?.reason === "disabled" ? reasonNotice("disabled") : details.currentNotice ?? (status && (statusNotice(status) ?? (!status.enabled ? reasonNotice("disabled") : undefined)))
  const lines = ["Prediction status snapshot — reopen to refresh.", "", `State: ${notice?.title ?? (status ? "Ready" : "Unavailable")}`]
  if (notice) lines.push(notice.message)
  if (status) {
    lines.push("", `Mode: ${status.automatic ? "Automatic" : "Manual only"}`, `Models: ${status.models ?? "Not configured"}`)
    if (status.contextFile) lines.push(`Context file: ${status.contextFile}`)
    lines.push(`Prediction escalation: ${status.escalation === "automatic" ? "Automatic — at most one abstention-triggered transition; errors continue through untried models and may consume paid provider quota." : status.escalation === "manual" ? "Manual — Alt+Shift+P tries an untried model using its provider's quota; errors fall back automatically." : "Off"}`)
    const groups = status.groups ?? (status.candidates ? [{ selectors: status.models ?? "", candidates: status.candidates }] : [])
    for (const [index, group] of groups.entries()) {
      lines.push(`Group ${index + 1}: ${group.selectors}`)
      if (!group.candidates.length) lines.push("  No matching models.")
      for (const model of group.candidates) lines.push(`  ${model.providerID}/${model.id}${model.variant ? "#" + model.variant : ""}: ${model.state}${model.reason ? " — " + model.reason : ""}${model.retryAt ? " Eligible after " + new Date(model.retryAt).toISOString() : ""}`)
    }
    if (status.warnings.length) lines.push("", "Settings warnings:", ...status.warnings)
  }
  if (details.lastNotice) {
    lines.push("", `Last failure: ${details.lastNotice.title}`)
    if (details.lastNotice.message !== notice?.message) lines.push(details.lastNotice.message)
  }
  if (details.suggestion) lines.push("", "Current suggestion:", details.suggestion)
  const technical = [
    `Service plugin: ${status?.pluginVersion ?? "unknown (legacy metadata)"}`,
    `Service feedback revision: ${status?.feedbackRevision ?? "unknown (legacy metadata)"}`,
    `Last outcome: ${status?.lastOutcome ?? "None"}`,
    `Last latency: ${status?.lastLatencyMs === undefined ? "Unknown" : status.lastLatencyMs + " ms"}`,
    `Timeout: ${status?.timeoutMs ?? "Unknown"} ms`,
    `Context turns: ${status?.contextTurns ?? "Unknown"}`,
    `GitHub PR context: ${status?.includeGithubPRContext ?? false}`,
    `Debug: ${status?.debug ?? "Unknown"}`,
    ...Object.entries(details.diagnostics ?? {}).map(([key, value]) => `${key}: ${String(value)}`),
  ]
  if (status && status.feedbackRevision !== feedbackRevision) technical.push("Feedback capabilities differ or are unknown. Check the installed client and server plugin versions to confirm compatibility.")
  return { summary: lines.join("\n"), details: technical.join("\n") }
}
