/**
 * Finding and focusing the browser window with xdotool, and its coordinates.
 */
import { state } from "./state";
import { runProcCapture, runProc } from "./run-process";
import { log } from "./log";

// =============================================================================
// Linux foreground detection
//
// OS-level input on Linux (xdotool key/mousemove/click without --window) goes
// through XTest, which targets the X server's currently-focused window. If
// the user has switched to another app, our keystrokes/clicks would land in
// THEIR window — bad. So before each OS-level action we check whether Chrome
// still owns the X focus. If yes → OS-level (real X events).
// If no → fall back to CDP via Playwright (renderer-level, doesn't disturb
// the user's foreground app).
//
// Cached: the Chrome process's window IDs don't change once Chrome is up.
// xdotool search by PID can return multiple windows (popups, dialogs); the
// active foreground id needs to match any one of them.
// =============================================================================

let cachedChromeWindowIds: string[] | null = null;

/** Reset the Chrome-window-id cache; called when Chrome (re)starts. */
export function resetChromeWindowIdCache(): void {
  cachedChromeWindowIds = null;
}

async function getChromeWindowIdsLinux(): Promise<string[]> {
  if (cachedChromeWindowIds && cachedChromeWindowIds.length > 0) {
    return cachedChromeWindowIds;
  }
  const pid = state.currentChromeSession?.process.pid;
  if (!pid) return [];
  try {
    const out = await runProcCapture("xdotool", ["search", "--pid", String(pid)]);
    const allIds = out.trim().split(/\s+/).filter(Boolean);
    if (allIds.length === 0) return [];

    // Filter to the main browser window(s): drop DevTools, extension popups,
    // and tiny widget windows. Without this, `activateChromeWindowLinux`
    // picks `chromeIds[0]` which is whichever xdotool returned first — often
    // a DevTools window when the user has DevTools open, and then xdotool
    // input goes to DevTools instead of the page.
    const mainIds: string[] = [];
    for (const id of allIds) {
      try {
        const name = (await runProcCapture("xdotool", ["getwindowname", id])).trim();
        if (
          !name ||
          name === "Chrome" ||
          name.includes("DevTools") ||
          name.startsWith("chrome-extension://")
        )
          continue;
        const geom = await runProcCapture("xdotool", ["getwindowgeometry", id]);
        const m = geom.match(/Geometry: (\d+)x(\d+)/);
        if (m && (parseInt(m[1], 10) <= 200 || parseInt(m[2], 10) <= 200)) continue;
        mainIds.push(id);
      } catch {
        /* skip unreadable window */
      }
    }

    // If the filter killed everything (unexpected — e.g. xdotool getwindowname
    // failed for the only window), fall back to all IDs rather than break.
    const ids = mainIds.length > 0 ? mainIds : allIds;
    cachedChromeWindowIds = ids;
    return ids;
  } catch {
    return [];
  }
}

/**
 * Returns true when the X server's currently-focused window belongs to our
 * Chrome process. On non-Linux platforms always returns false (caller
 * decides what to do per-platform). On Wayland/XWayland, getactivewindow
 * may not behave reliably; a failure is treated as "not focused" so we
 * conservatively fall back to CDP rather than risk leaking input.
 */
export async function isChromeFocusedLinux(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const chromeIds = await getChromeWindowIdsLinux();
  if (chromeIds.length === 0) return false;
  try {
    const active = (await runProcCapture("xdotool", ["getactivewindow"])).trim();
    return chromeIds.includes(active);
  } catch {
    return false;
  }
}

/**
 * Force Chrome to the foreground so subsequent OS-level input lands in it.
 * Used by `handleClickAt` (the typing-focus entry point) where falling back
 * to CDP would defeat the purpose: tunnel typing also relies on OS focus,
 * and a CDP click here would leave the next xdotool keystroke leaking into
 * whatever app the user has focused. Visible disruption is the trade-off
 * the user accepts when importing with the desktop tunnel-client.
 *
 * `windowactivate --sync` blocks until the X server confirms the focus
 * change, so the caller can xdotool-click immediately after returning.
 */
export async function activateChromeWindowLinux(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const chromeIds = await getChromeWindowIdsLinux();
  if (chromeIds.length === 0) {
    log("activateChromeWindowLinux: no Chrome window IDs found");
    return false;
  }
  // Picking the first id is fine — for normal browser windows the search
  // returns one. Pop-ups/dialogs would each have their own id, but those
  // aren't where typing-focus lands; the main browser window is.
  const targetId = chromeIds[0];
  log(
    `activateChromeWindowLinux: windowactivate --sync ${targetId} (chromeIds=[${chromeIds.join(",")}])`,
  );
  try {
    await runProc("xdotool", ["windowactivate", "--sync", targetId]);
    // Verify the activation actually took (some window managers refuse).
    const ok = await isChromeFocusedLinux();
    log(
      `activateChromeWindowLinux: ${ok ? "focused after activate" : "still not focused after activate (WM refused?)"}`,
    );
    return ok;
  } catch (err) {
    log(`activateChromeWindowLinux: failed (${err instanceof Error ? err.message : String(err)})`);
    return false;
  }
}

/**
 * Read Chrome's main window geometry from xdotool — that is, in *xdotool's
 * own coordinate system*. Different X11 setups (no scaling, GNOME fractional
 * scaling, multi-monitor, XWayland, etc.) report different units to xdotool
 * versus what Chrome's CDP reports for the same window, so we measure
 * instead of assuming a `dpr`-based conversion.
 *
 * Returns null when xdotool isn't available or no Chrome window can be
 * found — the caller falls back to a less-reliable derivation.
 */
async function getChromeXdotoolGeometryLinux(): Promise<{
  x: number;
  y: number;
  width: number;
  height: number;
} | null> {
  if (process.platform !== "linux") return null;
  const chromeIds = await getChromeWindowIdsLinux();
  if (chromeIds.length === 0) return null;
  // Walk the candidate window IDs (xdotool search --pid returns one per
  // top-level window — popups, dialogs, etc.). The main browser window is
  // the largest visible one; picking the largest by area is a robust
  // heuristic across WMs.
  let best: { x: number; y: number; width: number; height: number } | null = null;
  for (const id of chromeIds) {
    try {
      const out = await runProcCapture("xdotool", ["getwindowgeometry", "--shell", id]);
      const fields: Record<string, number> = {};
      for (const line of out.split("\n")) {
        const m = line.match(/^([A-Z]+)=(-?\d+)$/);
        if (m) fields[m[1]] = parseInt(m[2], 10);
      }
      if (
        typeof fields.X === "number" &&
        typeof fields.Y === "number" &&
        typeof fields.WIDTH === "number" &&
        typeof fields.HEIGHT === "number" &&
        fields.WIDTH > 0 &&
        fields.HEIGHT > 0
      ) {
        const cand = { x: fields.X, y: fields.Y, width: fields.WIDTH, height: fields.HEIGHT };
        if (!best || cand.width * cand.height > best.width * best.height) best = cand;
      }
    } catch {
      /* try next id */
    }
  }
  return best;
}

/**
 * Convert a CSS-pixel screen-coord path into xdotool's own coordinate
 * system, using empirically-measured scale factors derived from comparing
 * `Browser.getWindowForTarget.bounds` (CSS px / DIPs) with
 * `xdotool getwindowgeometry` (xdotool px) for the same window.
 *
 * This replaces all the dpr / "is xdotool physical or logical px?" guessing:
 * we just ask both subsystems where Chrome is, take the ratio, and apply it.
 * On dpr=1 setups with no compositor scaling the ratio is 1 and this is a
 * no-op. On HiDPI fractional-scaled setups (run 686: Framework laptop at
 * dpr=1.5) the ratio comes out ≈ dpr. On Wayland-via-XWayland or oddly
 * configured X servers the ratio can be something else entirely — and
 * that's fine, we don't care what it *should* be, only what it *is*.
 *
 * Returns null when xdotool's geometry is unavailable; the caller can then
 * decide whether to skip the OS-level click or attempt a fallback.
 */
async function scaleCssPathToXdotoolLinux(
  cssPath: { x: number; y: number }[],
  cdpBounds: { left: number; top: number; width: number; height: number },
): Promise<{
  path: { x: number; y: number }[];
  scaleX: number;
  scaleY: number;
  xdotoolGeo: { x: number; y: number; width: number; height: number };
} | null> {
  const xdotoolGeo = await getChromeXdotoolGeometryLinux();
  if (!xdotoolGeo) return null;
  if (cdpBounds.width <= 0 || cdpBounds.height <= 0) return null;

  const scaleX = xdotoolGeo.width / cdpBounds.width;
  const scaleY = xdotoolGeo.height / cdpBounds.height;

  // Anchor on xdotool's reported window position rather than cdpBounds *
  // scale. The two systems can have different screen origins (multi-monitor
  // edge cases, WM panel offsets); xdotool's own position is authoritative
  // for xdotool's coord system.
  const path = cssPath.map((p) => ({
    x: Math.round(xdotoolGeo.x + (p.x - cdpBounds.left) * scaleX),
    y: Math.round(xdotoolGeo.y + (p.y - cdpBounds.top) * scaleY),
  }));

  return { path, scaleX, scaleY, xdotoolGeo };
}

/**
 * Convert a CSS-pixel screen-coord path into the unit system expected by
 * the current platform's OS-API click helper.
 *
 * Linux: empirical scaling via `scaleCssPathToXdotoolLinux` — measures
 *   xdotool's actual window geometry against CDP's and uses that ratio,
 *   instead of guessing whether xdotool wants DIPs or physical px on this
 *   particular X11 / Wayland / scaling configuration. Falls back to a
 *   dpr-based approximation if xdotool can't report geometry (logs warn).
 * macOS: identity — CGEvent uses points which equal CSS px on Retina.
 * Windows: multiply by dpr — SetCursorPos on a DPI-aware process wants
 *   physical px. Untested on HiDPI Windows; if it lands wrong there, the
 *   right fix is to add an empirical measurement like Linux, not to
 *   reintroduce dpr math elsewhere.
 */
export async function convertCssPathToOsUnits(
  cssPath: { x: number; y: number }[],
  cdpBounds: { left: number; top: number; width: number; height: number },
  dpr: number,
): Promise<{ x: number; y: number }[]> {
  if (process.platform === "linux") {
    const scaled = await scaleCssPathToXdotoolLinux(cssPath, cdpBounds);
    if (scaled) {
      const tgt = scaled.path[scaled.path.length - 1];
      log(
        `osPath (linux): xdotoolGeo=(${scaled.xdotoolGeo.x},${scaled.xdotoolGeo.y} ` +
          `${scaled.xdotoolGeo.width}x${scaled.xdotoolGeo.height}) ` +
          `cdpBounds=(${cdpBounds.left},${cdpBounds.top} ${cdpBounds.width}x${cdpBounds.height}) ` +
          `scaleX=${scaled.scaleX.toFixed(3)} scaleY=${scaled.scaleY.toFixed(3)} → target=(${tgt.x},${tgt.y})`,
      );
      if (Math.abs(scaled.scaleX - scaled.scaleY) > 0.05) {
        log(
          `osPath (linux): WARN scaleX (${scaled.scaleX.toFixed(3)}) ≠ scaleY ` +
            `(${scaled.scaleY.toFixed(3)}) — non-uniform display scaling; click may drift`,
        );
      }
      return scaled.path;
    }
    log(`osPath (linux): xdotool getwindowgeometry unavailable — falling back to dpr=${dpr}`);
    return cssPath.map((p) => ({ x: Math.round(p.x * dpr), y: Math.round(p.y * dpr) }));
  }
  if (process.platform === "win32") {
    return cssPath.map((p) => ({ x: Math.round(p.x * dpr), y: Math.round(p.y * dpr) }));
  }
  // macOS (or anything else): pass through CSS px
  return cssPath.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
}
