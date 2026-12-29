/**
 * Clicking an element or a point on the page.
 */
import WebSocket from "ws";
import http from "http";
import { stoppedNotFront } from "../front-app-guard";
import { state } from "./state";
import { withDirectPageCdp } from "./chrome-window";
import { log, send } from "./log";
import { quadToBox, computeBezierPath } from "./pointer";
import {
  isChromeFocusedLinux,
  convertCssPathToOsUnits,
  activateChromeWindowLinux,
} from "./linux-window";
import { osClickUnavailable, pageToScreen, clickViaOsLevel, isPointInPageArea } from "./os-click";

/**
 * Click an element locally via direct CDP.
 * Executes: find element -> scroll into view -> get bounding box ->
 * compute random offset -> move mouse naturally -> click.
 */
/** Map modifier name to CDP key code + modifier bitmask */
const MODIFIER_MAP: Record<string, { key: string; code: string; keyCode: number; bit: number }> = {
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, bit: 2 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, bit: 8 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, bit: 1 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, bit: 4 },
};

export async function handleClickElement(
  requestId: string,
  selector: string,
  timeout: number,
  modifiers?: string[],
  button: "left" | "middle" | "right" = "left",
): Promise<void> {
  // Snapshot page targets before click to detect new tabs
  const cdpWsUrl = state.currentChromeSession!.cdpWsUrl;
  const portMatch = cdpWsUrl.match(/:(\d+)\//);
  const cdpPort = portMatch?.[1];
  let targetsBefore: string[] = [];
  if (cdpPort) {
    try {
      const targets: { id: string; type: string }[] = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${cdpPort}/json`, (res) => {
          let data = "";
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => {
            try {
              resolve(JSON.parse(data));
            } catch {
              resolve([]);
            }
          });
        });
        req.on("error", () => resolve([]));
        req.setTimeout(1000, () => {
          req.destroy();
          resolve([]);
        });
      });
      targetsBefore = targets.filter((t) => t.type === "page").map((t) => t.id);
    } catch {
      /* ignore */
    }
  }

  await withDirectPageCdp("clickElement", timeout + 5000, async (pageWs, nextId) => {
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
        }, timeout);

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
              `clickElement cdpCall parse error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        };

        pageWs.on("message", onMsg);
        pageWs.send(JSON.stringify({ id, method, params }));
      });
    };

    // 1. Find the element
    const { root } = await cdpCall<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdpCall<{ nodeId: number }>("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new Error(`Element not found: ${selector}`);

    // 2. Scroll element into view
    await cdpCall("DOM.scrollIntoViewIfNeeded", { nodeId });
    await new Promise((r) => setTimeout(r, 100));

    // 3. Get bounding box
    const { model } = await cdpCall<{ model: { content: number[] } }>("DOM.getBoxModel", {
      nodeId,
    });
    if (!model?.content || model.content.length < 8) {
      throw new Error(`Cannot get bounding box for: ${selector}`);
    }
    const box = quadToBox(model.content);

    // 4. Calculate target point with slight randomness (inner 80%)
    const paddingX = box.width * 0.1;
    const paddingY = box.height * 0.1;
    const targetX = box.x + paddingX + Math.random() * (box.width - 2 * paddingX);
    const targetY = box.y + paddingY + Math.random() * (box.height - 2 * paddingY);

    // 5. Move mouse along natural bezier path.
    // Start from the cursor's real last position so the path chains
    // continuously between actions, as a pointer does in a person's hand.
    // Fall back to a random viewport point only when we don't yet know
    // where the cursor sits (first action of a session).
    const fromX = state.lastCursorPos?.x ?? 1280 * (0.2 + Math.random() * 0.6);
    const fromY = state.lastCursorPos?.y ?? 800 * (0.2 + Math.random() * 0.6);
    const pagePath = computeBezierPath(fromX, fromY, targetX, targetY);
    // Record the new position eagerly — even if the click path below
    // throws, the cursor still moved, so the next action should chain
    // from here rather than re-teleport.
    state.lastCursorPos = { x: targetX, y: targetY };

    // Try OS-level click first so the browser window receives a real OS
    // mouse event and OS keyboard focus follows DOM focus. Falls back to
    // CDP if the OS path errors. See run 555 for the bug this fixes.
    //
    // On Linux, xdotool's mouse path moves the user's actual cursor to
    // the click target — if Chrome isn't currently focused, that yanks
    // the cursor away from whatever the user is doing in another app.
    // Skip OS-level (use CDP) when Chrome doesn't own X focus.
    const skipOsClickLinux = process.platform === "linux" && !(await isChromeFocusedLinux());
    if (skipOsClickLinux) {
      log("Chrome not focused, clicking via CDP to avoid cursor hijack");
      // Synthesized CDP middle-clicks don't reliably trigger Chromium's
      // native "open in new tab" path — the tab-open completion never
      // signals back and the request hangs to its full timeout. Fail
      // fast so the caller can fall back to its own Playwright-side
      // middle-click instead of waiting out the hang.
      if (button === "middle") {
        throw new Error("middle-click via CDP not supported when Chrome is not focused");
      }
    }
    const osClickOff = osClickUnavailable();
    if (osClickOff) log(`${osClickOff}, clicking via CDP`);
    if (!skipOsClickLinux && !osClickOff)
      try {
        const { bounds } = await cdpCall<{
          bounds: { left?: number; top?: number; width: number; height: number };
        }>("Browser.getWindowForTarget", {});
        // One evaluate for both: they are read together, so nothing can change
        // the window between them.
        const metrics = await cdpCall<{
          result: { value?: { innerHeight: number; dpr: number } };
        }>("Runtime.evaluate", {
          expression: "({ innerHeight: window.innerHeight, dpr: window.devicePixelRatio })",
          returnByValue: true,
        });

        const win = {
          left: bounds.left ?? 0,
          top: bounds.top ?? 0,
          width: bounds.width,
          height: bounds.height,
        };
        const viewportHeight = metrics.result?.value?.innerHeight ?? 0;
        const dpr = metrics.result?.value?.dpr ?? 1;

        const cssScreenPath = pagePath.map((p) => pageToScreen(p.x, p.y, win, viewportHeight));
        const osPath = await convertCssPathToOsUnits(cssScreenPath, win, dpr);
        await clickViaOsLevel(osPath, button, modifiers ?? []);
        return; // skip the CDP click path below
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // macOS / Windows: the browser was not the app in front. Same rule as
        // on Linux above: no synthesized middle-click, fail fast instead.
        if (button === "middle" && stoppedNotFront(err)) {
          throw new Error("middle-click via CDP not supported when Chrome is not focused", {
            cause: err,
          });
        }
        log(`OS-level click failed (${msg}), falling back to CDP`);
      }

    // CDP fallback (preserved for safety on unexpected errors).
    for (const point of pagePath) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: point.x, y: point.y },
        }),
      );
      if (point.delayMs > 0) {
        await new Promise((r) => setTimeout(r, point.delayMs));
      }
    }

    // 6. Small pause before clicking
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));

    // 7. Press modifier keys (if any)
    const modifierBitmask = (modifiers || []).reduce((mask, mod) => {
      const info = MODIFIER_MAP[mod];
      if (info) {
        pageWs.send(
          JSON.stringify({
            id: nextId(),
            method: "Input.dispatchKeyEvent",
            params: {
              type: "rawKeyDown",
              key: info.key,
              code: info.code,
              windowsVirtualKeyCode: info.keyCode,
              modifiers: mask | info.bit,
            },
          }),
        );
        return mask | info.bit;
      }
      return mask;
    }, 0);

    // 8. Click (with modifier bitmask on mouse events)
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: {
          type: "mousePressed",
          x: targetX,
          y: targetY,
          button,
          clickCount: 1,
          modifiers: modifierBitmask,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 30 + Math.random() * 50));
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: {
          type: "mouseReleased",
          x: targetX,
          y: targetY,
          button,
          clickCount: 1,
          modifiers: modifierBitmask,
        },
      }),
    );

    // 9. Release modifier keys (in reverse order)
    for (const mod of (modifiers || []).slice().reverse()) {
      const info = MODIFIER_MAP[mod];
      if (info) {
        pageWs.send(
          JSON.stringify({
            id: nextId(),
            method: "Input.dispatchKeyEvent",
            params: {
              type: "keyUp",
              key: info.key,
              code: info.code,
              windowsVirtualKeyCode: info.keyCode,
            },
          }),
        );
      }
    }
  });

  // Check if a new tab appeared after the click
  let newTabOpened = false;
  if (cdpPort && targetsBefore.length > 0) {
    // Brief wait for the browser to create the tab target
    await new Promise((r) => setTimeout(r, 300));
    try {
      const targets: { id: string; type: string }[] = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${cdpPort}/json`, (res) => {
          let data = "";
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => {
            try {
              resolve(JSON.parse(data));
            } catch {
              resolve([]);
            }
          });
        });
        req.on("error", () => resolve([]));
        req.setTimeout(1000, () => {
          req.destroy();
          resolve([]);
        });
      });
      const pagesAfter = targets.filter((t) => t.type === "page").map((t) => t.id);
      newTabOpened = pagesAfter.some((id) => !targetsBefore.includes(id));
    } catch {
      /* ignore */
    }
  }

  send({ type: "clickElementResponse", requestId, success: true, newTabOpened });
  log(
    `Clicked element locally: ${selector}${modifiers?.length ? ` [${modifiers.join("+")}]` : ""}${newTabOpened ? " (new tab opened)" : ""}`,
  );
}

/**
 * Click at viewport-relative CSS-pixel coordinates without resolving a
 * selector. Used by the cloud's humanType to focus an input before typing,
 * site-agnostic (works with shadow DOM, iframes, dynamic IDs) since the
 * caller already has a Playwright element handle and just needs the focus to
 * land on its bounding box.
 *
 * Through the system where it may (os-click.ts), so that the system's
 * keyboard focus follows and typing through the system lands in the page.
 * Through the browser otherwise: on macOS and Windows while input through the
 * system is off on the device, and on Linux when Chrome does not have the X
 * focus and is not brought forward. A click through the browser moves the
 * page's focus only, and the typing after it then goes through the browser
 * too (typing.ts asks first whether a page has the keyboard). The caller's
 * check of `document.activeElement` in `humanType` catches a click that
 * missed.
 */
export async function handleClickAt(
  requestId: string,
  pageX: number,
  pageY: number,
  timeout: number,
  modifiers?: string[],
  button: "left" | "middle" | "right" = "left",
): Promise<void> {
  // Decide whether to use OS-level (xdotool) or CDP click. The choice
  // gates the whole strategy:
  //   • OS-level: real X11 mouse event → moves OS focus → xdotool typing
  //     after this lands in Chrome.
  //   • CDP: dispatched via Input.dispatchMouseEvent → moves DOM focus
  //     only → handleTypeText will detect Chrome-not-focused and fall
  //     back to CDP key events for typing too. Synthetic events, but
  //     doesn't disturb the user's foreground app.
  //
  // When Chrome is already focused: OS-level. When the user has another
  // app focused: respect `sessionKeepMinimized` — that flag is the user's
  // explicit "keep Chrome out of my way" preference, so we don't yank it
  // to the foreground. Without that flag, we force-focus on the
  // assumption the user wants the import visible.
  log(
    `clickAt request: page=(${Math.round(pageX)}, ${Math.round(pageY)}) ` +
      `timeout=${timeout}ms button=${button}` +
      `${modifiers?.length ? ` mods=[${modifiers.join(",")}]` : ""} ` +
      `keepMinimized=${state.sessionKeepMinimized}`,
  );

  let useOsLevel = false;
  let decisionReason = "";
  const osClickOff = osClickUnavailable();
  if (osClickOff) {
    decisionReason = `${process.platform}: ${osClickOff} → CDP`;
  } else if (process.platform === "linux") {
    if (await isChromeFocusedLinux()) {
      useOsLevel = true;
      decisionReason = "Chrome already X-focused";
    } else if (!state.sessionKeepMinimized) {
      useOsLevel = await activateChromeWindowLinux();
      decisionReason = useOsLevel
        ? "Chrome activated to foreground"
        : "Chrome activation failed → CDP";
    } else {
      decisionReason = "Chrome not focused + keepMinimized → CDP";
    }
  } else {
    // macOS / Windows: the click script checks, right before its first event,
    // that the browser is the app in front; when it is not, the click goes
    // through CDP below. Nothing brings the browser to the front here.
    useOsLevel = true;
    decisionReason = `${process.platform}: OS-level if the browser is in front`;
  }
  log(`clickAt decision: useOsLevel=${useOsLevel} (${decisionReason})`);

  await withDirectPageCdp("clickAt", timeout + 5000, async (pageWs, nextId) => {
    const cdpCall = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = nextId();
        const timer = setTimeout(() => {
          pageWs.removeListener("message", onMsg);
          reject(new Error(`${method} timeout`));
        }, timeout);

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
            log(`clickAt cdpCall parse error: ${err instanceof Error ? err.message : String(err)}`);
          }
        };

        pageWs.on("message", onMsg);
        pageWs.send(JSON.stringify({ id, method, params }));
      });
    };

    // Viewport size is only needed for the OS-level path's page→screen
    // translation; CDP click works in viewport coords directly. `innerHeight`
    // rather than `cssLayoutViewport.clientHeight` — see pageToScreen.
    const viewport = await cdpCall<{
      result: { value?: { innerHeight: number; innerWidth: number } };
    }>("Runtime.evaluate", {
      expression: "({ innerHeight: window.innerHeight, innerWidth: window.innerWidth })",
      returnByValue: true,
    });
    const viewportH = viewport.result?.value?.innerHeight ?? 0;
    const viewportW = viewport.result?.value?.innerWidth ?? 0;

    // Start the bezier from the cursor's real last position so the path
    // chains between actions; fall back to a random viewport point only
    // on the first action of a session. See handleClickElement for the
    // full rationale.
    const fromX = state.lastCursorPos?.x ?? viewportW * (0.2 + Math.random() * 0.6);
    const fromY = state.lastCursorPos?.y ?? viewportH * (0.2 + Math.random() * 0.6);
    const pagePath = computeBezierPath(fromX, fromY, pageX, pageY);
    state.lastCursorPos = { x: pageX, y: pageY };

    if (useOsLevel) {
      const { bounds } = await cdpCall<{
        bounds: { left?: number; top?: number; width: number; height: number };
      }>("Browser.getWindowForTarget", {});
      const dprResult = await cdpCall<{ result: { value?: number } }>("Runtime.evaluate", {
        expression: "window.devicePixelRatio",
        returnByValue: true,
      });
      const win = {
        left: bounds.left ?? 0,
        top: bounds.top ?? 0,
        width: bounds.width,
        height: bounds.height,
      };
      const dpr = dprResult.result?.value ?? 1;
      const cssScreenPath = pagePath.map((p) => pageToScreen(p.x, p.y, win, viewportH));
      const chromeBarHeight = Math.round(win.height - viewportH);
      const cssClickPoint = cssScreenPath[cssScreenPath.length - 1];
      log(
        `clickAt coords: win=(${win.left},${win.top} ${win.width}x${win.height}) ` +
          `viewport=${viewportW}x${viewportH} dpr=${dpr} chromeBar=${chromeBarHeight} | ` +
          `page=(${Math.round(pageX)},${Math.round(pageY)}) → ` +
          `cssScreen=(${cssClickPoint.x},${cssClickPoint.y}) pathPts=${cssScreenPath.length}`,
      );

      // Bounds-check the click target against Chrome's content area in CSS
      // px. If the math takes us outside the window, firing the OS click
      // would land on another app — fail loudly with a typed error rather
      // than silently miss.
      if (!isPointInPageArea(cssClickPoint.x, cssClickPoint.y, win, viewportH)) {
        throw new Error(
          `clickAt: computed CSS screen point (${cssClickPoint.x}, ${cssClickPoint.y}) ` +
            `is outside Chrome content area ` +
            `(win=${win.left},${win.top} ${win.width}x${win.height}, ` +
            `viewportH=${viewportH}, dpr=${dpr}); ` +
            `refusing to click — would land on another app`,
        );
      }

      // Re-verify Chrome still owns X focus right before xdotool fires.
      // The earlier check at the top of handleClickAt is now stale — we did
      // several CDP round-trips and bezier-path math in between, and the
      // user could have alt-tabbed to another app.
      if (process.platform === "linux" && !(await isChromeFocusedLinux())) {
        throw new Error(
          "clickAt: Chrome lost X focus between focus check and OS click; " +
            "refusing to click — subsequent typing would leak to user's foreground app",
        );
      }

      // Convert CSS → OS-API units (xdotool px on Linux, points on macOS,
      // physical px on Windows). On Linux this uses empirically-measured
      // scale factors from xdotool's own getwindowgeometry; we don't trust
      // dpr-based assumptions across display-server configurations.
      const osPath = await convertCssPathToOsUnits(cssScreenPath, win, dpr);
      try {
        await clickViaOsLevel(osPath, button, modifiers ?? []);
        return;
      } catch (err) {
        // macOS / Windows only: the script stopped before clicking because
        // another app was in front (or it could not ask). Click through the
        // browser instead; the typing that follows makes the same check and
        // goes the same way. Any other failure is still an error.
        if (!stoppedNotFront(err)) throw err;
        useOsLevel = false;
        log(
          `clickAt: no OS-level click (${err instanceof Error ? err.message : String(err)}), clicking via CDP`,
        );
      }
    }

    // CDP fallback. DOM focus moves to the element (so subsequent CDP
    // typing in handleTypeText lands there), but OS focus stays on the
    // user's foreground app. The cloud's humanType verifies focus via
    // `document.activeElement` and aborts cleanly if the click missed.
    for (const point of pagePath) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: point.x, y: point.y },
        }),
      );
      if (point.delayMs > 0) {
        await new Promise((r) => setTimeout(r, point.delayMs));
      }
    }
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));

    const modifierBitmask = (modifiers ?? []).reduce((mask, mod) => {
      const info = MODIFIER_MAP[mod];
      if (info) {
        pageWs.send(
          JSON.stringify({
            id: nextId(),
            method: "Input.dispatchKeyEvent",
            params: {
              type: "rawKeyDown",
              key: info.key,
              code: info.code,
              windowsVirtualKeyCode: info.keyCode,
              modifiers: mask | info.bit,
            },
          }),
        );
        return mask | info.bit;
      }
      return mask;
    }, 0);

    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: {
          type: "mousePressed",
          x: pageX,
          y: pageY,
          button,
          clickCount: 1,
          modifiers: modifierBitmask,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 30 + Math.random() * 50));
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: {
          type: "mouseReleased",
          x: pageX,
          y: pageY,
          button,
          clickCount: 1,
          modifiers: modifierBitmask,
        },
      }),
    );

    for (const mod of (modifiers ?? []).slice().reverse()) {
      const info = MODIFIER_MAP[mod];
      if (info) {
        pageWs.send(
          JSON.stringify({
            id: nextId(),
            method: "Input.dispatchKeyEvent",
            params: {
              type: "keyUp",
              key: info.key,
              code: info.code,
              windowsVirtualKeyCode: info.keyCode,
            },
          }),
        );
      }
    }
  });

  send({ type: "clickAtResponse", requestId, success: true });
  log(
    `Clicked at (${Math.round(pageX)}, ${Math.round(pageY)}) via ${useOsLevel ? "OS-level mouse" : "CDP"}${modifiers?.length ? ` [${modifiers.join("+")}]` : ""}`,
  );
}
