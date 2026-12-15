/**
 * CDP bridge between the tunnel WebSocket and Chrome's CDP WebSocket.
 *
 * Relays all CDP traffic bidirectionally:
 * - Server (via tunnel) → Chrome
 * - Chrome → Server (via tunnel)
 */

import WebSocket from "ws";
import type { ClientMessage } from "./protocol";
import { answered, guardCommand, hiddenFromServer, refusal, type CdpCommand } from "./cdp-guard";

interface CdpBridgeOptions {
  /** Chrome's CDP WebSocket URL */
  cdpWsUrl: string;
  /** The tunnel WebSocket (to the server) */
  tunnelWs: WebSocket;
  /** Called when the server sends Target.setAutoAttach (Playwright reconnecting) */
  onPlaywrightReconnect?: () => void;
  /** Called when Chrome reports a new target attached (new tab opened) */
  onNewTarget?: () => void;
}

interface CdpBridge {
  /** Close the bridge and CDP connection */
  close: () => void;
}

/**
 * Create a bridge between the tunnel and Chrome's CDP.
 */
export function createCdpBridge(options: CdpBridgeOptions): Promise<CdpBridge> {
  const { cdpWsUrl, tunnelWs, onPlaywrightReconnect, onNewTarget } = options;
  let playwrightReconnectFired = false;

  return new Promise((resolve, reject) => {
    console.log(`[CDP Bridge] Connecting to Chrome: ${cdpWsUrl}`);

    const chromeWs = new WebSocket(cdpWsUrl);

    chromeWs.on("open", () => {
      console.log("[CDP Bridge] Connected to Chrome CDP");

      // CDP traffic stats — logged periodically so you can see data flow
      // without flooding the console with per-message logs
      let serverToChrome = 0;
      let chromeToServer = 0;
      let serverToChromeBytes = 0;
      let chromeToServerBytes = 0;
      const statsInterval = setInterval(() => {
        if (serverToChrome > 0 || chromeToServer > 0) {
          console.log(
            `[CDP Bridge] Traffic: server→chrome ${serverToChrome} msgs (${fmtBytes(serverToChromeBytes)}), ` +
              `chrome→server ${chromeToServer} msgs (${fmtBytes(chromeToServerBytes)})`,
          );
          serverToChrome = 0;
          chromeToServer = 0;
          serverToChromeBytes = 0;
          chromeToServerBytes = 0;
        }
      }, 10_000);

      // Auto-resume targets that the server doesn't handle.
      // Playwright sets Target.setAutoAttach({ waitForDebuggerOnStart: true })
      // which pauses ALL new tabs. During intervention (Playwright disconnected),
      // nobody resumes user-opened tabs, so they hang. We give the server 500ms
      // to handle each new target; if it doesn't, we resume it ourselves.
      const pendingTargets = new Map<string, NodeJS.Timeout>();
      let nextResumeId = 1_000_000;

      // Ids of commands THIS bridge sent on Playwright's CDP socket.
      //
      // The auto-resume below is our own command, not a relayed one, but Chrome
      // replies to it on the same socket and everything Chrome says is forwarded
      // to the server. Playwright then receives a reply to a request it never
      // issued, finds no pending callback, and throws a bare "Assertion error"
      // from CRSession._onMessage, which ends the run. The high starting number
      // avoids colliding with Playwright's ids, which was never the problem:
      // Playwright rejects any id it did not issue. So the reply is swallowed
      // here. The browser image has done this since its run 1044
      // (browser repo, src/cdp-bridge.ts); this is the same fix.
      const selfIssuedIds = new Set<number>();

      // What this device refuses to do for the server (cdp-guard.ts).
      // Returns the command to send on, or null when the browser does not
      // get it and the server has its answer from here.
      const guarded = (cdp: CdpCommand): CdpCommand | null => {
        const verdict = guardCommand(cdp);
        if (verdict.action === "pass") return cdp;
        if (verdict.action === "rewrite") return verdict.command;
        const answer =
          verdict.action === "answer"
            ? answered(cdp, verdict.result)
            : refusal(cdp, verdict.reason);
        if (verdict.action === "refuse") {
          console.log(`[CDP Bridge] Refused ${cdp.method}: ${verdict.reason}`);
        }
        if (typeof cdp.id === "number" && tunnelWs.readyState === WebSocket.OPEN) {
          const reply: ClientMessage = { type: "cdp", data: JSON.stringify(answer) };
          tunnelWs.send(JSON.stringify(reply));
        }
        return null;
      };

      // Server → Chrome: relay CDP messages from tunnel to Chrome
      const tunnelHandler = (rawData: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(rawData.toString());

          if (msg.type === "cdp" && chromeWs.readyState === WebSocket.OPEN) {
            // The browser gets the command as it was read here, written
            // out again: never the server's own bytes, which another parser
            // could read differently. What cannot be read is not passed on.
            let parsed: unknown;
            try {
              parsed = JSON.parse(msg.data);
            } catch {
              parsed = null;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              console.log("[CDP Bridge] Dropped a message from the server that is not a command");
              return;
            }
            const allowed = guarded(parsed as CdpCommand);
            if (!allowed) return;
            let cdpData = JSON.stringify(allowed);
            // Detect server resuming a target — cancel our fallback timer
            // Also detect Playwright reconnecting via Target.setAutoAttach
            try {
              const cdp = JSON.parse(cdpData);
              if (cdp.method === "Runtime.runIfWaitingForDebugger" && cdp.sessionId) {
                const timer = pendingTargets.get(cdp.sessionId);
                if (timer) {
                  clearTimeout(timer);
                  pendingTargets.delete(cdp.sessionId);
                }
              }
              if (cdp.method === "Target.setAutoAttach" && !playwrightReconnectFired) {
                playwrightReconnectFired = true;
                onPlaywrightReconnect?.();
              }
              // Inject background/focus params into Target.createTarget to prevent
              // Chrome from stealing focus when opening new tabs during an import.
              // - background: true — open tab in background (supported in stable CDP)
              // - focus: false — don't change window focus state (experimental, newer Chrome)
              // Chrome ignores unknown params, so both are safe to send.
              // Note: these params don't reliably prevent focus stealing on all Linux
              // WM/display setups, so tunnel-client probes at session start and enables
              // a re-minimize fallback if needed (see probeBackgroundTabSupport).
              if (cdp.method === "Target.createTarget") {
                cdp.params = {
                  ...cdp.params,
                  background: true,
                  focus: false,
                };
                cdpData = JSON.stringify(cdp);
              }
            } catch {
              /* not JSON or no method — relay as-is */
            }

            chromeWs.send(cdpData);
            serverToChrome++;
            serverToChromeBytes += msg.data.length;
          } else if (msg.type === "cdpBinary" && chromeWs.readyState === WebSocket.OPEN) {
            // Commands are text. A binary frame from the server cannot be
            // read here the way the browser would read it, so it is not
            // passed on. The browser's own binary frames still go up.
            console.log("[CDP Bridge] Dropped a binary frame from the server");
          }
          // Other message types handled by tunnel-client
        } catch (err) {
          console.log(
            `[CDP Bridge] Tunnel message parse error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };
      tunnelWs.on("message", tunnelHandler);

      // Chrome → Server: relay CDP messages from Chrome to tunnel
      chromeWs.on("message", (data, isBinary) => {
        if (tunnelWs.readyState !== WebSocket.OPEN) return;

        const dataLen = isBinary ? (data as Buffer).length : data.toString().length;
        chromeToServer++;
        chromeToServerBytes += dataLen;

        // Detect new auto-attached targets waiting for debugger
        if (!isBinary) {
          try {
            const cdp = JSON.parse(data.toString());

            // Swallow the reply to a command we issued ourselves (see
            // selfIssuedIds). Only replies carry an id; events do not, so this
            // cannot drop an event.
            if (typeof cdp.id === "number" && selfIssuedIds.has(cdp.id)) {
              selfIssuedIds.delete(cdp.id);
              console.log(`[CDP Bridge] Swallowed reply to our own command (id ${cdp.id})`);
              return;
            }

            // The device's own world, made for its focus question: the server
            // is not told it exists (cdp-guard.ts, hiddenFromServer).
            if (hiddenFromServer(cdp)) return;

            if (
              cdp.method === "Target.attachedToTarget" &&
              cdp.params?.waitingForDebugger &&
              cdp.params?.sessionId
            ) {
              const sessionId = cdp.params.sessionId as string;
              onNewTarget?.();
              // Give the server 500ms to resume; if it doesn't, we do it
              const timer = setTimeout(() => {
                pendingTargets.delete(sessionId);
                if (chromeWs.readyState === WebSocket.OPEN) {
                  const resumeId = nextResumeId++;
                  selfIssuedIds.add(resumeId);
                  const resumeMsg = JSON.stringify({
                    id: resumeId,
                    method: "Runtime.runIfWaitingForDebugger",
                    sessionId,
                  });
                  chromeWs.send(resumeMsg);
                  console.log(
                    `[CDP Bridge] Auto-resumed unhandled target (session ${sessionId.slice(0, 8)}...)`,
                  );
                }
              }, 500);
              pendingTargets.set(sessionId, timer);
            }
          } catch {
            /* not JSON — just relay */
          }
        }

        if (isBinary) {
          const msg: ClientMessage = {
            type: "cdpBinary",
            data: (data as Buffer).toString("base64"),
          };
          tunnelWs.send(JSON.stringify(msg));
        } else {
          const msg: ClientMessage = {
            type: "cdp",
            data: data.toString(),
          };
          tunnelWs.send(JSON.stringify(msg));
        }
      });

      // Cleanup when Chrome disconnects
      chromeWs.on("close", () => {
        console.log("[CDP Bridge] Chrome CDP disconnected");
        clearInterval(statsInterval);
        tunnelWs.removeListener("message", tunnelHandler);
      });

      chromeWs.on("error", (err) => {
        console.error("[CDP Bridge] Chrome CDP error:", err.message);
      });

      resolve({
        close() {
          clearInterval(statsInterval);
          for (const timer of pendingTargets.values()) clearTimeout(timer);
          pendingTargets.clear();
          // A resume whose reply never arrived would otherwise sit here for the
          // life of the process.
          selfIssuedIds.clear();
          tunnelWs.removeListener("message", tunnelHandler);
          if (chromeWs.readyState === WebSocket.OPEN) {
            chromeWs.close();
          }
          console.log("[CDP Bridge] Closed");
        },
      });
    });

    chromeWs.on("error", (err) => {
      reject(new Error(`Failed to connect to Chrome CDP: ${err.message}`));
    });
  });
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
