/**
 * The browser's window and its active page, over CDP.
 */
import WebSocket from "ws";
import http from "http";
import { log } from "./log";
import { state } from "./state";

/**
 * Look up a page target ID from Chrome's HTTP /json endpoint.
 */
export async function findPageTarget(cdpWsUrl: string): Promise<{ port: string; pageId: string }> {
  const match = cdpWsUrl.match(/:(\d+)\//);
  if (!match) throw new Error("Cannot extract port from CDP URL");
  const port = match[1];

  const targets: { id: string; type: string }[] = await new Promise((resolve, reject) => {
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
      reject(new Error("Timeout fetching targets"));
    });
  });

  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("No page targets found");
  return { port, pageId: page.id };
}

/**
 * Send CDP commands on a short-lived browser-level WebSocket connection.
 * Sends messages sequentially (id 1, then id 2 on reply, etc.) and returns
 * the result of the last message.
 */
async function cdpBrowserCall(
  cdpWsUrl: string,
  pageId: string,
  messages: { method: string; params?: Record<string, unknown> }[],
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const cdpWs = new WebSocket(cdpWsUrl);
    const timeout = setTimeout(() => {
      cdpWs.close();
      reject(new Error("Timeout"));
    }, 3000);
    let step = 0;

    cdpWs.on("open", () => {
      cdpWs.send(
        JSON.stringify({
          id: 1,
          ...messages[0],
          params: { targetId: pageId, ...messages[0].params },
        }),
      );
    });

    cdpWs.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.id !== step + 1) return;
        if (msg.error) {
          clearTimeout(timeout);
          cdpWs.close();
          reject(new Error(`${messages[step].method}: ${msg.error.message}`));
          return;
        }
        step++;
        if (step >= messages.length) {
          clearTimeout(timeout);
          cdpWs.close();
          resolve(msg.result);
        } else {
          // Pass windowId from previous result into next message's params
          const params = { ...messages[step].params };
          if (msg.result?.windowId !== undefined) params.windowId = msg.result.windowId;
          cdpWs.send(JSON.stringify({ id: step + 1, method: messages[step].method, params }));
        }
      } catch (err) {
        log(
          `cdpBrowserCall: JSON parse error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    cdpWs.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * Get Chrome's current window state via a short-lived CDP connection.
 */
async function getChromeWindowState(cdpWsUrl: string): Promise<string> {
  const { pageId } = await findPageTarget(cdpWsUrl);
  const result = await cdpBrowserCall(cdpWsUrl, pageId, [{ method: "Browser.getWindowForTarget" }]);
  return (result as { bounds?: { windowState?: string } })?.bounds?.windowState ?? "unknown";
}

/**
 * Minimize or restore Chrome's window via a short-lived CDP connection.
 */
export async function setChromeWindowState(
  cdpWsUrl: string,
  state: "minimized" | "normal",
): Promise<void> {
  const { pageId } = await findPageTarget(cdpWsUrl);
  await cdpBrowserCall(cdpWsUrl, pageId, [
    { method: "Browser.getWindowForTarget" },
    { method: "Browser.setWindowBounds", params: { bounds: { windowState: state } } },
  ]);
}

let reMinimizeTimer: NodeJS.Timeout | null = null;

export function reMinimize(cdpWsUrl: string): void {
  if (!state.sessionKeepMinimized) return;
  if (reMinimizeTimer) clearTimeout(reMinimizeTimer);
  reMinimizeTimer = setTimeout(async () => {
    reMinimizeTimer = null;
    try {
      const state = await getChromeWindowState(cdpWsUrl);
      if (state === "minimized") return;
      await setChromeWindowState(cdpWsUrl, "minimized");
      log("Chrome re-minimized after new tab (focus was stolen)");
    } catch (err) {
      log(`Re-minimize failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, 300);
}

/**
 * Open a direct CDP WebSocket to the active page target and run a callback.
 * Shared by handleTypeText, handleScrollWheel, handleMouseMove.
 */
export async function withDirectPageCdp(
  label: string,
  timeoutMs: number,
  fn: (pageWs: WebSocket, nextId: () => number) => Promise<void>,
): Promise<void> {
  if (!state.currentChromeSession) {
    log(`${label} but no Chrome session`);
    return;
  }

  const cdpWsUrl = state.currentChromeSession.cdpWsUrl;
  const { port, pageId } = await findPageTarget(cdpWsUrl);

  const targets: { id: string; type: string; webSocketDebuggerUrl?: string }[] = await new Promise(
    (resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
        let data = "";
        res.on("data", (chunk: string) => (data += chunk));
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

  const pageTarget = targets.find((t) => t.id === pageId && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    log(`${label}: no page WebSocket URL found`);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl!);
    const timeout = setTimeout(() => {
      pageWs.close();
      reject(new Error(`${label} timeout`));
    }, timeoutMs);
    let msgId = 1;
    const nextId = () => msgId++;

    pageWs.on("open", async () => {
      try {
        await fn(pageWs, nextId);
        clearTimeout(timeout);
        pageWs.close();
        resolve();
      } catch (err) {
        clearTimeout(timeout);
        pageWs.close();
        reject(err);
      }
    });

    pageWs.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * The process id of the import's browser, for the check that goes in front
 * of every keystroke script on macOS and Windows (front-app-guard.ts).
 * Throws when no browser is running, which the callers treat like any other
 * failure of the OS-level path: they type through the browser instead.
 */
export function browserPid(): number {
  const pid = state.currentChromeSession?.process.pid;
  if (!pid) throw new Error("no browser process to send keystrokes to");
  return pid;
}
