/**
 * Scrolling and moving the pointer.
 */
import WebSocket from "ws";
import { withDirectPageCdp } from "./chrome-window";
import { inNotches, notchPx } from "../human-input";
import { log, send } from "./log";
import { state } from "./state";

/**
 * Turn the wheel at a point, in whole notches of this system's wheel: a page
 * can tell any other step from a real one, and older servers send steps of
 * any size. The pause after each step stays the one it came with.
 */
export async function turnWheel(
  pageWs: Pick<WebSocket, "send">,
  nextId: () => number,
  x: number,
  y: number,
  steps: { deltaY: number; delayMs: number }[],
): Promise<void> {
  for (const { deltaY, delayMs } of inNotches(steps, notchPx(process.platform))) {
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseWheel", x, y, deltaX: 0, deltaY },
      }),
    );
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }
}

/**
 * Scroll locally via direct CDP Input.dispatchMouseEvent (mouseWheel).
 * Steps are pre-computed by the server (amounts + delays).
 */
export async function handleScrollWheel(
  mouseX: number,
  mouseY: number,
  steps: { deltaY: number; delayMs: number }[],
): Promise<void> {
  await withDirectPageCdp("scrollWheel", 30_000, async (pageWs, nextId) => {
    // Move mouse to scroll position
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseMoved", x: mouseX, y: mouseY },
      }),
    );

    await turnWheel(pageWs, nextId, mouseX, mouseY, steps);
  });
  log(`Scrolled ${steps.length} steps locally`);
}

/**
 * Move mouse along a pre-computed path via direct CDP Input.dispatchMouseEvent.
 * Path points (bezier curve + tremor) are computed by the server.
 */
export async function handleMouseMove(
  steps: { x: number; y: number; delayMs: number }[],
): Promise<void> {
  await withDirectPageCdp("mouseMove", 30_000, async (pageWs, nextId) => {
    for (const step of steps) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: step.x, y: step.y },
        }),
      );
      if (step.delayMs > 0) {
        await new Promise((r) => setTimeout(r, step.delayMs));
      }
    }
  });
  if (steps.length > 0) {
    const end = steps[steps.length - 1];
    state.lastCursorPos = { x: end.x, y: end.y };
  }
  log(`Moved mouse locally (${steps.length} points)`);
}

/** Convert a CDP content quad [x1,y1,x2,y2,x3,y3,x4,y4] to a bounding box. */
export function quadToBox(quad: number[]): { x: number; y: number; width: number; height: number } {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

/**
 * Compute a natural bezier curve path with tremor between two points.
 * Mirrors the server's pointer-path logic.
 */
export function computeBezierPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): { x: number; y: number; delayMs: number }[] {
  const steps = 15 + Math.floor(Math.random() * 15);
  const dx = toX - fromX;
  const dy = toY - fromY;
  const dist = Math.sqrt(dx * dx + dy * dy);

  if (dist < 5) return [{ x: toX, y: toY, delayMs: 0 }];

  const arcAmount = dist * (0.1 + Math.random() * 0.2) * (Math.random() < 0.5 ? 1 : -1);
  const perpX = -dy / dist;
  const perpY = dx / dist;
  const cpX = (fromX + toX) / 2 + perpX * arcAmount;
  const cpY = (fromY + toY) / 2 + perpY * arcAmount;

  const points: { x: number; y: number; delayMs: number }[] = [];
  for (let i = 1; i <= steps; i++) {
    const linear = i / steps;
    const t = linear * linear * (3 - 2 * linear);
    const oneMinusT = 1 - t;
    let x = oneMinusT * oneMinusT * fromX + 2 * oneMinusT * t * cpX + t * t * toX;
    let y = oneMinusT * oneMinusT * fromY + 2 * oneMinusT * t * cpY + t * t * toY;

    if (i < steps) {
      const tremorFade = Math.max(0, 1 - Math.max(0, (linear - 0.8) / 0.2));
      const tremorAmount = 2 * tremorFade;
      x += (Math.random() - 0.5) * tremorAmount;
      y += (Math.random() - 0.5) * tremorAmount;
    }

    const delayMs =
      i < steps ? Math.round((4 + Math.random() * 6) * (1 - 0.6 * Math.sin(linear * Math.PI))) : 0;

    points.push({ x, y, delayMs });
  }
  return points;
}

/**
 * Scroll through the page to reveal lazy-loaded content, entirely locally.
 * Uses real mouse wheel CDP events + Runtime.evaluate for height checks.
 * Returns when content stops growing or max rounds reached.
 */
export async function handleScrollRevealLazyContent(
  requestId: string,
  viewport: { width: number; height: number },
  maxRounds: number,
  noChangeLimit: number,
): Promise<void> {
  await withDirectPageCdp("scrollRevealLazyContent", 60_000, async (pageWs, nextId) => {
    // Helper to send a CDP command and await its response
    const cdpCall = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = nextId();
        const timer = setTimeout(() => {
          pageWs.removeListener("message", onMsg);
          reject(new Error(`${method} timeout`));
        }, 10_000);

        const onMsg = (raw: WebSocket.RawData) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.id === id) {
              clearTimeout(timer);
              pageWs.removeListener("message", onMsg);
              if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
              else resolve((msg.result || {}) as T);
            }
          } catch (err) {
            log(
              `scrollReveal cdpCall parse error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        };

        pageWs.on("message", onMsg);
        pageWs.send(JSON.stringify({ id, method, params }));
      });
    };

    // Get initial scroll height
    const { result: initialResult } = await cdpCall<{ result: { value: number } }>(
      "Runtime.evaluate",
      { expression: "document.documentElement.scrollHeight", returnByValue: true },
    );
    let previousHeight = initialResult.value;
    let totalScrollSteps = 0;
    let noChangeCount = 0;

    for (let round = 0; round < maxRounds && noChangeCount < noChangeLimit; round++) {
      // Randomize mouse position within viewport
      const mouseX = viewport.width * (0.3 + Math.random() * 0.4);
      const mouseY = viewport.height * (0.3 + Math.random() * 0.3);
      const steps = 2 + Math.floor(Math.random() * 3); // 2-4 steps

      // Move mouse to scroll position
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: mouseX, y: mouseY },
        }),
      );

      // Scroll with real mouse wheel events
      const flicks = Array.from({ length: steps }, () => ({
        deltaY: 500 + (Math.random() - 0.5) * 400, // 300-700
        delayMs: 80 + Math.random() * 60, // 80-140ms
      }));
      await turnWheel(pageWs, nextId, mouseX, mouseY, flicks);
      totalScrollSteps += steps;

      // Check if scroll height grew
      const { result: heightResult } = await cdpCall<{ result: { value: number } }>(
        "Runtime.evaluate",
        { expression: "document.documentElement.scrollHeight", returnByValue: true },
      );
      const currentHeight = heightResult.value;

      if (currentHeight > previousHeight) {
        previousHeight = currentHeight;
        noChangeCount = 0;

        // Wait for lazy content to load, then check again
        await new Promise((r) => setTimeout(r, 500));
        const { result: afterResult } = await cdpCall<{ result: { value: number } }>(
          "Runtime.evaluate",
          { expression: "document.documentElement.scrollHeight", returnByValue: true },
        );
        if (afterResult.value > previousHeight) {
          previousHeight = afterResult.value;
        }
      } else {
        noChangeCount++;
      }
    }

    send({
      type: "scrollRevealLazyContentResponse",
      requestId,
      success: true,
      totalScrollSteps,
      finalHeight: previousHeight,
    });
    log(`Scroll-reveal done locally: ${totalScrollSteps} steps, height=${previousHeight}px`);
  });
}
