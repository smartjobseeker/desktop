/**
 * Tunnel WebSocket client.
 *
 * Connects to the SJS server, authenticates, and handles
 * session commands (start/stop Chrome, relay CDP traffic).
 */

import type { AppConfig } from "./config";
import type { ServerMessage } from "./protocol";
import { TunnelConnection } from "./tunnel-connection";
import { state, type TunnelClientEvents, type TunnelStatus } from "./tunnel/state";
import { log, send, logTrace, withStep } from "./tunnel/log";
import {
  enqueueLifecycle,
  handleStartSession,
  stopSession,
  setStatus,
  handleReleaseCdp,
} from "./tunnel/session";
import { systemInputSwitchCounts, withInputGate } from "./tunnel/input-gate";
import { handleTypeText, handleClearInput } from "./tunnel/typing";
import {
  handleScrollWheel,
  handleMouseMove,
  handleScrollRevealLazyContent,
} from "./tunnel/pointer";
import { handleScreenshotRequest } from "./tunnel/screenshot";
import { handleClickElement, handleClickAt } from "./tunnel/click";
import { setChromeWindowState } from "./tunnel/chrome-window";
import { handleRawMouseEvent, handleRawScrollEvent, handleRawKeyEvent } from "./tunnel/raw-input";

// Sent to the server on auth, which shows it on the Devices page. Bumped with
// package.json by scripts/release.sh, and the release workflow refuses a tag
// it does not match: by hand it fell behind, and v0.4.3-beta.2 reported itself
// as 0.4.0-beta.2.
export const APP_VERSION = "0.4.3-beta.7";

async function handleCdpVersionRequest(): Promise<void> {
  if (!state.currentChromeSession) {
    log("CDP version request but no Chrome session");
    return;
  }

  log(
    ` ⬆ Sending: cdpVersionResponse (${(state.currentChromeSession.versionInfo as { Browser?: string }).Browser || "unknown"})`,
  );
  send({
    type: "cdpVersionResponse",
    version: state.currentChromeSession.versionInfo,
  });
}

function handleMessage(msg: ServerMessage): void {
  if (msg.type !== "cdp" && msg.type !== "cdpBinary") {
    logTrace(` ⬇ Received: ${msg.type}`);
  }

  switch (msg.type) {
    case "startSession":
      log(
        `   Config: headed=${state.showBrowserWindow && (msg.config.headed ?? true)}, startUrl=${msg.config.startUrl || "(none)"}, profileId=${msg.config.profileId ?? "(none)"}`,
      );
      enqueueLifecycle("startSession", () => handleStartSession(msg.config));
      break;

    case "stopSession":
      enqueueLifecycle("stopSession", async () => {
        await stopSession();
        setStatus("connected");
      });
      break;

    case "releaseCdp":
      enqueueLifecycle("releaseCdp", handleReleaseCdp);
      break;

    case "cdpVersionRequest":
      handleCdpVersionRequest();
      break;

    case "typeText":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleTypeText(msg.text, msg.charDelayMs, msg.submitAfter ?? false, msg.requestId),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: typeText failed: ${error}`);
        if (msg.requestId)
          send({ type: "typeTextResponse", requestId: msg.requestId, success: false, error });
      });
      break;

    case "clearInput":
      withStep(msg.stepId, () => withInputGate(() => handleClearInput())).catch((err) => {
        log(`ERROR: clearInput failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "scrollWheel":
      withStep(msg.stepId, () =>
        withInputGate(() => handleScrollWheel(msg.mouseX, msg.mouseY, msg.steps)),
      ).catch((err) => {
        log(`ERROR: scrollWheel failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "mouseMove":
      withStep(msg.stepId, () => withInputGate(() => handleMouseMove(msg.steps))).catch((err) => {
        log(`ERROR: mouseMove failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "screenshotRequest":
      withStep(msg.stepId, () =>
        handleScreenshotRequest(msg.requestId, msg.format || "jpeg", msg.quality ?? 50),
      ).catch((err) => {
        log(`ERROR: screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
        send({ type: "screenshotResponse", requestId: msg.requestId, data: null });
      });
      break;

    case "clickElement":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleClickElement(msg.requestId, msg.selector, msg.timeout, msg.modifiers, msg.button),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: clickElement failed: ${error}`);
        send({ type: "clickElementResponse", requestId: msg.requestId, success: false, error });
      });
      break;

    case "clickAt":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleClickAt(msg.requestId, msg.x, msg.y, msg.timeout, msg.modifiers, msg.button),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: clickAt failed: ${error}`);
        send({ type: "clickAtResponse", requestId: msg.requestId, success: false, error });
      });
      break;

    case "scrollRevealLazyContent":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleScrollRevealLazyContent(
            msg.requestId,
            msg.viewport,
            msg.maxRounds,
            msg.noChangeLimit,
          ),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: scrollRevealLazyContent failed: ${error}`);
        send({
          type: "scrollRevealLazyContentResponse",
          requestId: msg.requestId,
          success: false,
          totalScrollSteps: 0,
          finalHeight: 0,
          error,
        });
      });
      break;

    case "logConfig":
      // Server is opening an import run — switch on debug forwarding if it asked
      // for verbose logs; otherwise we still forward info+ levels by default.
      state.logForwardingVerbose = !!msg.verbose;
      log(
        `Log forwarding: ${state.logForwardingVerbose ? "verbose (debug+)" : "info+"} (run ${msg.runId ?? "(none)"})`,
      );
      break;

    case "setMinimized":
      state.sessionKeepMinimized = msg.minimized;
      if (state.currentChromeSession) {
        setChromeWindowState(
          state.currentChromeSession.cdpWsUrl,
          msg.minimized ? "minimized" : "normal",
        )
          .then(() => {
            log(`Chrome window ${msg.minimized ? "minimized" : "restored"}`);
          })
          .catch((err) => {
            log(`ERROR: setMinimized failed: ${err instanceof Error ? err.message : String(err)}`);
          });
      }
      break;

    case "rawMouseEvent":
      handleRawMouseEvent(msg).catch((err) => {
        log(`ERROR: rawMouseEvent failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "rawScrollEvent":
      handleRawScrollEvent(msg).catch((err) => {
        log(`ERROR: rawScrollEvent failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "rawKeyEvent":
      handleRawKeyEvent(msg).catch((err) => {
        log(`ERROR: rawKeyEvent failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "cdp":
    case "cdpBinary":
      // These are handled by the CDP bridge listener
      break;

    // Two requests the server makes of a browser image and this app cannot
    // serve. Both were unhandled, so the page that asked waited for its
    // timeout and showed a generic failure. Answer at once, with the reason.
    case "openPage":
      state.conn?.send({
        type: "openPageResponse",
        requestId: msg.requestId,
        success: false,
        error: 'This device runs the desktop app. Use "Open Browser" in the app on that device.',
      });
      break;

    case "startVnc":
      state.conn?.send({
        type: "vncError",
        error:
          "The desktop app has no live view. Its browser window opens on the device's own screen.",
      });
      break;

    case "stopVnc":
      break;

    default:
      log(` ⬇ Unknown message type: ${(msg as { type: string }).type}`);
  }
}

/** The server and key the current `conn` was built with. */
let connTarget = "";

export function connect(config: AppConfig, eventHandlers?: TunnelClientEvents): void {
  state.events = eventHandlers || {};
  state.showBrowserWindow = config.headed !== false;
  state.systemInput = config.systemInput === true;

  // A key pasted with a space or a line break around it is refused as a wrong
  // key. The settings form checks the trimmed value, so send the trimmed value.
  const serverUrl = config.serverUrl?.trim();
  const apiToken = config.apiToken?.trim();

  if (!serverUrl || !apiToken) {
    log("ERROR:Server URL and API token are required");
    state.events.onError?.("Server URL and API token are required");
    return;
  }

  // The connection keeps the server and key it was built with. Without this a
  // corrected key was saved and the old one was sent again until the app was
  // restarted.
  const target = `${serverUrl}\n${apiToken}\n${config.autoReconnect}`;
  if (state.conn && target !== connTarget) {
    state.conn.disconnect();
    state.conn = null;
    state.cloudLogsEnabled = false;
    stopSession().catch(() => {});
  }

  if (!state.conn) {
    connTarget = target;
    state.conn = new TunnelConnection({
      serverUrl,
      auth: { token: apiToken, version: APP_VERSION },
      autoReconnect: config.autoReconnect,
      log,
      onStatusChange: (s) => setStatus(s),
      onAuthOk: (msg) => {
        state.cloudLogsEnabled = true;
        log(`   Profile ID: ${msg.profileId}`);
        logSystemInput();
      },
      onMessage: (msg) => handleMessage(msg as ServerMessage),
      onDisconnect: ({ code, reason }) => {
        state.cloudLogsEnabled = false;
        stopSession().catch(() => {});
        // Hard auth failure — surface to the UI so the user knows their
        // token is wrong rather than seeing endless reconnect attempts.
        if (code === 4004) state.events.onError?.(reason || "Invalid device key");
      },
    });
  }

  state.conn.connect();
}

/**
 * The device's system-input setting (input-gate.ts), saved while the app
 * runs. It counts from the next action, and the server's log says so.
 */
export function setSystemInput(on: boolean): void {
  if (state.systemInput === on) return;
  state.systemInput = on;
  logSystemInput();
}

/** Say in the run log how input goes on this device, where the setting decides it. */
function logSystemInput(): void {
  if (!systemInputSwitchCounts()) return;
  log(
    state.systemInput
      ? "   Typing and clicking: through the system, turned on for this device"
      : "   Typing and clicking: through the browser (the system route is off on this device)",
  );
}

export function disconnect(): void {
  state.conn?.disconnect();
  stopSession().catch(() => {});
}

export function getStatus(): TunnelStatus {
  return state.status;
}

/** Whether an import's browser is running right now. */
export function isBrowserRunning(): boolean {
  return state.currentChromeSession !== null;
}
