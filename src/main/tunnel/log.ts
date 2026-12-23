/**
 * Log lines, to the local file and to the server.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientMessage } from "../protocol";
import { state } from "./state";

// ============================================================================
// Cloud log forwarding
// ============================================================================
// The tunnel-client's `log()` writes to a local file via `events.onLog`. Each
// call is also fire-and-forwarded over the WS as a `clientLog` message so the
// cloud can interleave tunnel and import logs in the run dashboard. Filter
// rules (info/warn/error always; debug only when verbose) match the cloud's
// expectation. Forwarding is fully best-effort — disconnect drops lines, no
// queue or buffer, so the local file remains the source of truth for full
// per-device history.

const stepContext = new AsyncLocalStorage<{ stepId: number | undefined }>();

/** Redact potentially sensitive substrings from a forwarded log message. */
function redactForCloud(message: string): string {
  // Strip query strings from URLs — they can contain tokens, search terms, or
  // user identifiers that don't need to leave the device.
  return message.replace(/(https?:\/\/[^\s?]+)\?[^\s]*/g, "$1");
}

/**
 * Forward a log line to the cloud over the WS. Filtered by level + the
 * verbose flag set by the server's `logConfig` message. Errors swallowed —
 * forwarding must never affect tunnel operation.
 */
function forwardLog(level: "debug" | "info" | "warn" | "error", message: string): void {
  if (level === "debug" && !state.logForwardingVerbose) return;
  if (!state.cloudLogsEnabled || !state.conn) return;
  try {
    state.conn.send({
      type: "clientLog",
      level,
      message: redactForCloud(message),
      ts: Date.now(),
      stepId: stepContext.getStore()?.stepId,
    });
  } catch {
    // Best-effort.
  }
}

export function log(message: string): void {
  state.events.onLog?.(`[Tunnel] ${message}`);
  forwardLog("info", message);
}

/**
 * Same as log() locally, but forwards at debug-level instead of info. Used
 * for high-volume operational traces (WS envelope `↑ Sending` / `↓ Received`,
 * heartbeat acks) that flood the run dashboard at info level. Local file
 * keeps them full-fidelity for per-device debugging.
 */
export function logTrace(message: string): void {
  state.events.onLog?.(`[Tunnel] ${message}`);
  forwardLog("debug", message);
}

/** Run `fn` inside an ALS context that carries the active stepId for any
 *  log() calls made during command handling. The command's `stepId` field
 *  (if present) is what cloud's `step()` was in at the moment it issued the
 *  command — propagating it back lets cloud+tunnel logs share the same step
 *  subtree in the debug view. */
export function withStep<T>(stepId: number | undefined, fn: () => Promise<T>): Promise<T> {
  return stepContext.run({ stepId }, fn);
}

export function send(msg: ClientMessage): void {
  if (msg.type !== "cdp" && msg.type !== "cdpBinary" && msg.type !== "pong") {
    logTrace(
      ` ⬆ Sending: ${msg.type}${msg.type === "sessionError" ? ` (${(msg as { error: string }).error})` : ""}`,
    );
  }
  state.conn?.send(msg);
}
