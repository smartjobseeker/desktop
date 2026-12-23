/**
 * Screenshots of the active page.
 */
import WebSocket from "ws";
import { log, send } from "./log";
import { inputInFlight } from "./input-gate";
import { state } from "./state";

/**
 * One attempt at the browser-level CDP screenshot flow: connect, find a
 * page target, attach, captureScreenshot, detach. Returns the base64 data
 * on success, null on any failure (timeout, websocket error, no target,
 * empty data). Caller retries.
 */
function captureScreenshotOnce(
  cdpWsUrl: string,
  format: string,
  quality: number,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const browserWs = new WebSocket(cdpWsUrl);
    let done = false;
    const finish = (data: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      browserWs.close();
      resolve(data);
    };
    const timeout = setTimeout(() => finish(null), 5000);
    let msgId = 1;
    let cdpSessionId = "";

    browserWs.on("open", () => {
      browserWs.send(JSON.stringify({ id: msgId++, method: "Target.getTargets" }));
    });

    browserWs.on("message", (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.id === 1 && msg.result?.targetInfos) {
          const pages = (
            msg.result.targetInfos as { targetId: string; type: string; url: string }[]
          ).filter(
            (t) => t.type === "page" && !t.url.startsWith("chrome://") && t.url !== "about:blank",
          );
          const target = pages[pages.length - 1] || pages[0];
          if (!target) return finish(null);
          browserWs.send(
            JSON.stringify({
              id: msgId++,
              method: "Target.attachToTarget",
              params: { targetId: target.targetId, flatten: true },
            }),
          );
          return;
        }

        if (msg.id === 2 && msg.result?.sessionId) {
          cdpSessionId = msg.result.sessionId;
          browserWs.send(
            JSON.stringify({
              id: msgId++,
              method: "Page.captureScreenshot",
              sessionId: cdpSessionId,
              params: { format, quality },
            }),
          );
          return;
        }

        if (msg.id === 3) {
          const data = msg.result?.data || null;
          if (cdpSessionId) {
            browserWs.send(
              JSON.stringify({
                id: msgId++,
                method: "Target.detachFromTarget",
                params: { sessionId: cdpSessionId },
              }),
            );
          }
          finish(data);
        }
      } catch (err) {
        log(`Screenshot CDP parse error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    browserWs.on("error", () => finish(null));
  });
}

/**
 * Capture a screenshot via a direct browser-level CDP connection.
 * Connects to Chrome's browser WebSocket (separate from Playwright's),
 * finds the most recently created page target, attaches to it, takes
 * a screenshot, and detaches. Since this is a completely separate
 * connection, Playwright never sees the attach/detach events.
 *
 * Retries up to 3 times on transient failures (websocket blips, CDP timeouts).
 * Without the retry, a single tunnel-side hiccup made the importer lose a
 * frame and downstream code had to handle null data — now we give it a
 * couple of chances before giving up.
 */
export async function handleScreenshotRequest(
  requestId: string,
  format: string,
  quality: number,
): Promise<void> {
  if (inputInFlight > 0) {
    // An input command is running — skip the capture so we don't compete
    // for CDP. Live-view treats a null frame as "keep the last image"; the
    // next poll catches up once the input completes.
    send({ type: "screenshotResponse", requestId, data: null });
    return;
  }

  if (!state.currentChromeSession) {
    send({ type: "screenshotResponse", requestId, data: null });
    return;
  }

  const cdpWsUrl = state.currentChromeSession.cdpWsUrl;
  const MAX_ATTEMPTS = 3;
  let data: string | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    data = await captureScreenshotOnce(cdpWsUrl, format, quality);
    if (data) break;
    if (attempt < MAX_ATTEMPTS) {
      log(`Screenshot attempt ${attempt}/${MAX_ATTEMPTS} returned no data, retrying...`);
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  send({ type: "screenshotResponse", requestId, data });
}
