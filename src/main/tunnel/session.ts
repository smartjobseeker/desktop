/**
 * Starting, releasing and stopping a browser session, one at a time.
 */
import WebSocket from "ws";
import http from "http";
import { launchChrome } from "../chrome-manager";
import { followImport } from "../chrome-profile-dir";
import { createCdpBridge } from "../cdp-bridge";
import { openDeviceRules } from "../device-rules";
import { state, type TunnelStatus } from "./state";
import { log, send } from "./log";
import { resetChromeWindowIdCache } from "./linux-window";
import { reMinimize, setChromeWindowState } from "./chrome-window";
import { deviceRulesHold } from "./input-gate";

/**
 * Serializes lifecycle operations (startSession / stopSession / releaseCdp)
 * onto a single promise chain so they can't interleave.
 *
 * Without this, the cloud sending `releaseCdp` immediately followed by
 * `stopSession` would fire both handlers concurrently — `stopSession`
 * would null out `currentChromeSession` mid-flight through
 * `handleReleaseCdp`, producing "Failed to restore Chrome: Timeout" and
 * NPEs on follow-up `.cdpWsUrl` access (run 688 trailing errors).
 *
 * Errors thrown by enqueued tasks are caught here so one bad handler
 * doesn't break the chain for everything queued after it.
 */
let lifecycleQueue: Promise<void> = Promise.resolve();

export function enqueueLifecycle(label: string, fn: () => Promise<void>): void {
  if (label === "stopSession") state.pendingStopSession = true;
  lifecycleQueue = lifecycleQueue.then(fn).catch((err) => {
    log(`lifecycle error in ${label}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

export function setStatus(newStatus: TunnelStatus): void {
  state.status = newStatus;
  state.events.onStatusChange?.(newStatus);
  log(`Status: ${newStatus}`);
}

export async function handleStartSession(config: {
  startUrl?: string;
  headed?: boolean;
  keepMinimized?: boolean;
  profileId?: number;
  ownersImport?: boolean;
}): Promise<void> {
  try {
    setStatus("scraping");
    state.sessionKeepMinimized = config.keepMinimized ?? true;
    state.lastCursorPos = null;

    // Stop any existing session
    if (state.currentChromeSession) {
      log("Stopping existing session before starting new one");
    }
    await stopSession();

    // Launch Chrome
    log("Launching Chrome...");
    const profileKey =
      typeof config.profileId === "number" ? `profile-${config.profileId}` : undefined;
    // Sign-ins made through "Open Browser" before the first import go with
    // the first profile that runs here, and "Open Browser" opens this
    // profile from now on, unless the import is somebody else's
    // (chrome-profile-dir.ts).
    followImport(profileKey, { ownersImport: config.ownersImport, log });
    state.currentChromeSession = await launchChrome({
      headed: state.showBrowserWindow && (config.headed ?? true),
      // Per-credential profile dir so each platform account keeps its own
      // cookies / remember-me state and Chrome doesn't present every account
      // as the same logged-out device. Falls back to the shared dir when the
      // server doesn't send a profile id (see chrome-manager).
      profileKey,
      // Pin a stable window size so the CSS viewport doesn't vary with
      // whatever the user's WM happened to restore. A common laptop size,
      // which pages lay out for predictably.
      windowSize: { width: 1280, height: 800 },
    });
    resetChromeWindowIdCache();

    // The device's rules first: the server gets no line to a browser that
    // has not taken them.
    const sessionCdpUrl = state.currentChromeSession.cdpWsUrl;
    const sessionRules = await openDeviceRules(sessionCdpUrl, {
      log,
      onLost: () => {
        if (state.currentDeviceRules !== sessionRules) return;
        // Not expected while the browser runs. The server's line to it goes
        // at once, input stays off the system's keyboard (deviceRulesHold),
        // and the session ends: no browser is left running without the rules.
        if (state.currentCdpBridge) {
          log("Closing CDP bridge: the device's rules are no longer in the browser");
          state.currentCdpBridge.close();
          state.currentCdpBridge = null;
        }
        enqueueLifecycle("deviceRulesLost", async () => {
          if (state.currentDeviceRules !== sessionRules) return;
          await stopSession();
          send({ type: "sessionError", error: "The browser session ended on this device." });
          setStatus("connected");
        });
      },
    });
    state.currentDeviceRules = sessionRules;

    // Create CDP bridge
    log("Creating CDP bridge...");
    const sessionBridge = await createCdpBridge({
      cdpWsUrl: sessionCdpUrl,
      tunnelWs: state.conn!.rawSocket,
      onNewTarget: () => reMinimize(sessionCdpUrl),
    });
    // The rules may have gone while the bridge was opening.
    if (state.currentDeviceRules !== sessionRules || !sessionRules.holding) {
      sessionBridge.close();
      throw new Error("the device's rules did not stay in the browser");
    }
    state.currentCdpBridge = sessionBridge;

    // Tell the server Chrome is ready
    send({
      type: "sessionReady",
      cdpVersion: state.currentChromeSession.versionInfo as {
        Browser: string;
        webSocketDebuggerUrl: string;
      },
    });

    log("Session started, CDP bridge active");

    // Minimize Chrome so it doesn't steal focus during an import
    if (state.sessionKeepMinimized) {
      setTimeout(async () => {
        try {
          await setChromeWindowState(sessionCdpUrl, "minimized");
          log("Chrome minimized");
        } catch (err) {
          log(`Failed to minimize Chrome: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, 500);
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`ERROR: Failed to start session: ${error}`);
    // No browser is left running without the device's rules in it.
    if (state.currentChromeSession && !deviceRulesHold()) await stopSession();
    send({ type: "sessionError", error });
    setStatus("connected");
  }
}

/**
 * Reload all page targets via a short-lived CDP connection.
 * Uses Chrome's HTTP endpoint to discover targets, then sends
 * Page.reload on a temporary WebSocket per page.
 */
async function reloadAllPages(browserCdpWsUrl: string): Promise<void> {
  // Extract port from the browser CDP URL (ws://127.0.0.1:{port}/...)
  const match = browserCdpWsUrl.match(/:(\d+)\//);
  if (!match) return;
  const port = match[1];

  // Get list of targets from Chrome's /json endpoint
  const targets: { id: string; type: string; webSocketDebuggerUrl?: string }[] = await new Promise(
    (resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error("Invalid JSON from /json"));
          }
        });
      });
      req.on("error", reject);
      req.setTimeout(3000, () => {
        req.destroy();
        reject(new Error("Timeout"));
      });
    },
  );

  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  log(` Reloading ${pages.length} page(s) after CDP release`);

  for (const page of pages) {
    try {
      const pageWs = new WebSocket(page.webSocketDebuggerUrl!);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          pageWs.close();
          reject(new Error("Timeout"));
        }, 3000);
        pageWs.on("open", () => {
          pageWs.send(JSON.stringify({ id: 1, method: "Page.reload" }));
          // Give Chrome a moment to process, then close
          setTimeout(() => {
            clearTimeout(timeout);
            pageWs.close();
            resolve();
          }, 200);
        });
        pageWs.on("error", (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    } catch (err) {
      log(` Failed to reload page ${page.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export async function handleReleaseCdp(): Promise<void> {
  if (!state.currentCdpBridge || !state.currentChromeSession || !state.conn?.isOpen) return;

  // Skip everything when a stopSession is already queued behind us. The
  // restore + reconnect + page reload would all get torn down again in
  // milliseconds — wasted work and a visible window flash on shutdown.
  // Still close the bridge so stopSession's `currentCdpBridge.close()`
  // is a no-op rather than touching a stale handle.
  if (state.pendingStopSession) {
    log("releaseCdp: stopSession queued — short-circuiting (closing bridge only)");
    state.currentCdpBridge.close();
    state.currentCdpBridge = null;
    return;
  }

  // Snapshot the session reference at entry. `stopSession` (which can
  // arrive milliseconds after `releaseCdp` if the cloud is shutting down
  // the run) will null out `currentChromeSession` — if we keep reading the
  // module-level binding after each await we hit a NOENT in the middle of
  // the function. Snapshotting + checking the live ref after each await
  // means "session was torn down, nothing to release" is a graceful exit
  // instead of two ERROR log lines on the normal shutdown sequence.
  const session = state.currentChromeSession;
  const tunnelWs = state.conn.rawSocket;

  log("Releasing CDP bridge (resetting session state)...");
  state.currentCdpBridge.close();
  state.currentCdpBridge = null;

  // Restore Chrome so the user can interact during manual intervention
  try {
    await setChromeWindowState(session.cdpWsUrl, "normal");
    log("Chrome restored for intervention");
  } catch (err) {
    // If session was torn down during the await, this failure is expected
    // — Chrome is already dead. Otherwise it's a real problem worth logging.
    if (state.currentChromeSession === session) {
      log(`Failed to restore Chrome: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (state.currentChromeSession !== session) {
    log("releaseCdp: session torn down during restore — skipping reconnect");
    return;
  }
  // Second check: stopSession may have arrived during the restore. If so,
  // skip the expensive reconnect + reload — same reasoning as the entry
  // check, just catches a later arrival.
  if (state.pendingStopSession) {
    log("releaseCdp: stopSession queued during restore — skipping reconnect");
    return;
  }

  // Immediately reopen with a fresh CDP session — clears all Playwright
  // state (auto-attach, page sessions, domain enablements) so Chrome
  // behaves like a normal browser during manual intervention. The device's
  // own rules are not the server's state and stay: file dialogs and
  // downloads remain off in this browser while the session lasts.
  if (!deviceRulesHold()) {
    log("releaseCdp: the device's rules are not in the browser — no new bridge");
    return;
  }
  try {
    const cdpUrl = session.cdpWsUrl;
    const newBridge = await createCdpBridge({
      cdpWsUrl: cdpUrl,
      tunnelWs,
      onPlaywrightReconnect() {
        if (!state.sessionKeepMinimized) return;
        // Playwright reconnected — minimize Chrome again after a short delay
        setTimeout(async () => {
          try {
            await setChromeWindowState(cdpUrl, "minimized");
            log("Chrome re-minimized after Playwright reconnect");
          } catch (err) {
            log(
              `Failed to re-minimize Chrome: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }, 500);
      },
      onNewTarget: () => reMinimize(cdpUrl),
    });
    if (state.currentChromeSession !== session) {
      // Session ended while createCdpBridge was awaiting — discard the new
      // bridge so we don't leak a CDP connection to a dead Chrome.
      newBridge.close();
      log("releaseCdp: session torn down during reconnect — discarded fresh bridge");
      return;
    }
    if (!deviceRulesHold()) {
      // The rules went while the bridge was opening.
      newBridge.close();
      log("releaseCdp: the device's rules are not in the browser — discarded fresh bridge");
      return;
    }
    state.currentCdpBridge = newBridge;
    log("CDP bridge reconnected (fresh session)");

    // Reload all pages — existing tabs have stale network/JS state from
    // when Playwright was controlling them and won't work without a reload.
    await reloadAllPages(session.cdpWsUrl);
  } catch (err) {
    if (state.currentChromeSession === session) {
      log(
        `ERROR: Failed to reconnect CDP bridge: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export async function stopSession(): Promise<void> {
  // Clear the "stop is queued" flag — once we're actually executing, any
  // releaseCdp queued *behind* us shouldn't short-circuit on our account.
  state.pendingStopSession = false;
  if (state.currentCdpBridge) {
    log("Closing CDP bridge...");
    state.currentCdpBridge.close();
    state.currentCdpBridge = null;
  }
  if (state.currentDeviceRules) {
    state.currentDeviceRules.close();
    state.currentDeviceRules = null;
  }
  if (state.currentChromeSession) {
    log("Killing Chrome...");
    await state.currentChromeSession.kill();
    state.currentChromeSession = null;
  }
  state.lastCursorPos = null;
  // Reset cloud log-forwarding to safe defaults — the next session's
  // logConfig will refresh this if needed.
  state.logForwardingVerbose = false;
}
