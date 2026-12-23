/**
 * Clicking through the system's own mouse.
 */
import { spawn } from "child_process";
import { NOT_FRONT, foregroundCheckPowerShell, frontAppCheckJxa } from "../front-app-guard";
import { cgEventClickScript, sendInputClickScript } from "../os-click-scripts";
import { runProcCapture } from "./run-process";
import { log } from "./log";
import { deviceRulesHold } from "./input-gate";
import { browserPid } from "./chrome-window";

// =============================================================================
// OS-level click helpers (Linux/macOS/Windows)
//
// Why OS-level instead of CDP: typing on this client uses real OS keystrokes
// (xdotool / osascript / SendKeys) which target the OS-focused widget. CDP
// `Input.dispatchMouseEvent` updates DOM focus inside the renderer but does
// NOT move the browser window's OS keyboard focus, so after a navigation OS
// focus may park on the omnibox — and the next typing call leaks the input
// into the address bar. Routing clicks through OS-level mouse APIs keeps OS
// focus in sync with DOM focus.
// =============================================================================

const XDOTOOL_MODIFIER_MAP: Record<string, string> = {
  Control: "ctrl",
  Shift: "shift",
  Alt: "alt",
  Meta: "super",
};

const XDOTOOL_BUTTON_MAP: Record<"left" | "middle" | "right", number> = {
  left: 1,
  middle: 2,
  right: 3,
};

/**
 * Translate page coordinates (CSS pixels, viewport-relative) to absolute
 * screen coordinates for the OS-level click helpers.
 *
 * Both inputs are in CSS pixels (DIPs):
 *  - `Browser.getWindowForTarget` returns `bounds` in DIPs on all platforms.
 *  - `window.innerHeight` is by definition CSS px.
 *
 * The viewport height MUST come from `window.innerHeight`, not from
 * `Page.getLayoutMetrics().cssLayoutViewport.clientHeight` as it used to. The
 * two differ by exactly the horizontal scrollbar — `clientHeight` excludes it
 * and the window height does not — so on any page wide enough to scroll
 * sideways the subtraction credits the scrollbar to the toolbar and every
 * click lands that far BELOW its target. Measured on Chrome 149 under Xvfb:
 * same window, `clientHeight` 963 → 948 with a horizontal scrollbar while
 * `innerHeight` stayed 963. 15px, intermittent by whether the page happens to
 * scroll sideways, always downward — the "filter click lands one row low"
 * symptom, which once applied a wrong location filter and reported success.
 *
 * The output unit is whatever the per-platform input API uses:
 *  - Linux xdotool on X11: DIPs (the X server reports a logical screen size
 *    that matches Chrome's DIP space, even on HiDPI displays — confirmed by
 *    run 683 logs).
 *  - macOS CGEvent: points (== DIPs).
 *  - Windows SetCursorPos on a DPI-aware process: physical px. The Windows
 *    `clickViaSendInput` helper is responsible for scaling by `dpr` itself;
 *    `pageToScreen` stays in DIPs so the math is identical across platforms.
 *
 * Earlier versions of this multiplied by `dpr` here, producing a mixed-unit
 * `win.left + pageX * dpr` that landed clicks completely off-screen on
 * HiDPI Linux (run 683: dpr=1.5 → screenY = -289 for a target near the
 * viewport top because chromeBar went negative).
 */
export function pageToScreen(
  pageX: number,
  pageY: number,
  win: { left: number; top: number; height: number },
  viewportHeightCss: number,
): { x: number; y: number } {
  const chromeBarHeight = win.height - viewportHeightCss;
  return {
    x: Math.round(win.left + pageX),
    y: Math.round(win.top + chromeBarHeight + pageY),
  };
}

/**
 * Check whether a screen-coord point falls inside Chrome's page content area
 * (window minus the top chrome bars). Uses the same DIP-only unit
 * convention as `pageToScreen` so it's a consistent before/after check.
 *
 * Returned false means either the coord math is wrong (multi-monitor origin
 * edge cases, weird DPI scaling on the display server) or Chrome's window
 * moved/resized between `Browser.getWindowForTarget` and the actual OS
 * click. Either way, firing xdotool/CGEvent at that point risks clicking
 * some other app on the user's desktop — fail loudly instead.
 */
export function isPointInPageArea(
  screenX: number,
  screenY: number,
  win: { left: number; top: number; width: number; height: number },
  viewportHeightCss: number,
): boolean {
  const chromeBarHeight = win.height - viewportHeightCss;
  const x0 = win.left;
  const x1 = win.left + win.width;
  const y0 = win.top + chromeBarHeight;
  const y1 = win.top + win.height;
  return screenX >= x0 && screenX <= x1 && screenY >= y0 && screenY <= y1;
}

/**
 * Linux: real X11 mouse events via xdotool.
 *
 * `path` is in xdotool's own coordinate system — the caller is responsible
 * for the CSS-px → xdotool-px conversion (see `scaleCssPathToXdotoolLinux`),
 * since the right scale factor depends on display-server configuration and
 * can only be measured, not assumed.
 */
function clickViaXdotool(
  path: { x: number; y: number }[],
  button: "left" | "middle" | "right",
  modifiers: string[] = [],
): Promise<void> {
  const buttonNum = XDOTOOL_BUTTON_MAP[button];
  const xdotoolMods = modifiers
    .map((m) => XDOTOOL_MODIFIER_MAP[m])
    .filter((m): m is string => Boolean(m));

  // --sync only the final move — without it, xdotool returns before the X
  // server actually moves the cursor, and the trailing click can fire
  // mid-path. (Intermediate moves stay async; they just paint a trail.)
  const args: string[] = [];
  for (const mod of xdotoolMods) args.push("keydown", mod);
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    const isLast = i === path.length - 1;
    if (isLast) args.push("mousemove", "--sync");
    else args.push("mousemove");
    args.push(String(Math.round(p.x)), String(Math.round(p.y)));
  }
  args.push("click", String(buttonNum));
  for (const mod of xdotoolMods.slice().reverse()) args.push("keyup", mod);

  return new Promise<void>((resolve, reject) => {
    const proc = spawn("xdotool", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`xdotool click exit ${code}: ${stderr.trim()}`));
    });
  }).then(async () => {
    // Verify where the cursor actually landed. Coords here are already in
    // xdotool's unit system, so `actual` should match `target` exactly. A
    // mismatch would mean xdotool itself clamped or translated our coords
    // (e.g. clicking off-screen) — useful diagnostic data.
    try {
      const [loc, active] = await Promise.all([
        runProcCapture("xdotool", ["getmouselocation"]).catch(() => ""),
        runProcCapture("xdotool", ["getactivewindow", "getwindowname"]).catch(() => ""),
      ]);
      const target = path[path.length - 1];
      log(
        `xdotool post-click: target=(${Math.round(target.x)},${Math.round(target.y)}) ` +
          `actual=${loc.trim() || "(unknown)"} activeWindow=${active.trim() || "(unknown)"}`,
      );
    } catch {
      /* best-effort logging */
    }
  });
}

/**
 * macOS: real Quartz mouse events via osascript + JXA + CoreGraphics. The
 * JXA ObjC bridge calls `CGEventCreateMouseEvent`/`CGEventPost`, the same
 * APIs `cliclick` uses internally, so no third-party binary is needed.
 *
 * Coordinates are in macOS points (== CSS pixels on Retina), so the screen
 * path produced by pageToScreen (which stays in DIPs) lines up directly.
 * NOTE: macOS requires Accessibility / Input Monitoring permission for the
 * host process — the same grant the existing osascript typing path already
 * needs.
 */
function clickViaCgEvent(
  path: { x: number; y: number }[],
  button: "left" | "middle" | "right",
  modifiers: string[] = [],
  frontCheck: string,
): Promise<void> {
  const script = cgEventClickScript(path, button, modifiers, frontCheck);

  return new Promise((resolve, reject) => {
    const proc = spawn("osascript", ["-l", "JavaScript", "-e", script], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`osascript click exit ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Windows: real Win32 mouse events via PowerShell + SendInput P/Invoke.
 * `mouse_event` is the older API but still supported and simpler than
 * SendInput for absolute positioning of a single click. The whole sequence
 * runs in one PowerShell process to avoid per-step startup overhead.
 *
 * NOTE: SetCursorPos uses physical pixels on a DPI-aware process, but
 * `pageToScreen` now produces DIPs (the Linux/macOS-correct unit). If
 * Windows HiDPI clicks land in the wrong place once we test there, this
 * helper needs to multiply path coords by `devicePixelRatio` before
 * SetCursorPos — easier to fix at the platform boundary than to
 * re-introduce mixed units in `pageToScreen`.
 */
function clickViaSendInput(
  path: { x: number; y: number }[],
  button: "left" | "middle" | "right",
  modifiers: string[] = [],
  frontCheck: string,
): Promise<void> {
  const ps = sendInputClickScript(path, button, modifiers, frontCheck);

  return new Promise((resolve, reject) => {
    const proc = spawn("powershell", ["-NoProfile", "-Command", ps], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`powershell click exit ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Why an OS-level click is not to be tried on this system, or null when it is.
 *
 * Any system: the device's own rules are not in the browser (device-rules.ts),
 * so a click on an upload field would open the system's file dialog.
 *
 * Windows: the click script never ran there before 2026-12 (it was not valid
 * PowerShell, see `sendInputClickScript`), so every click at coordinates
 * failed. The script is repaired but has not clicked anything on a Windows
 * machine yet, and it moves the real cursor, so it stays off until someone
 * has watched it land: clicks go through the browser instead.
 * `SJS_WINDOWS_OS_CLICK=1` turns it on for that test.
 */
export function osClickUnavailable(): string | null {
  if (!deviceRulesHold()) return "the device's rules are not in the browser";
  if (process.platform === "win32" && process.env.SJS_WINDOWS_OS_CLICK !== "1") {
    return "OS-level click not verified on Windows yet (SJS_WINDOWS_OS_CLICK=1 turns it on)";
  }
  return null;
}

/**
 * Dispatch to the per-platform OS-level click implementation.
 *
 * `path` MUST already be in the per-platform OS-API unit system — the
 * caller is responsible for the CSS-px → OS-API conversion:
 *  - Linux:   use `scaleCssPathToXdotoolLinux` (empirical, measured from
 *             xdotool getwindowgeometry vs CDP bounds — no dpr assumptions).
 *  - macOS:   pass CSS px directly (CGEvent uses points == CSS px on Retina).
 *  - Windows: multiply by dpr before calling (SetCursorPos on a DPI-aware
 *             process wants physical px; untested on HiDPI Windows).
 *
 * Keeping the unit conversion at the call site, rather than buried in each
 * platform helper, makes the assumption explicit and easy to audit.
 */
export function clickViaOsLevel(
  path: { x: number; y: number }[],
  button: "left" | "middle" | "right",
  modifiers: string[] = [],
): Promise<void> {
  if (process.platform === "linux") return clickViaXdotool(path, button, modifiers);
  if (process.platform !== "darwin" && process.platform !== "win32") {
    return Promise.reject(new Error(`Unsupported platform: ${process.platform}`));
  }
  // macOS / Windows: the click script itself checks that the browser is the
  // app in front, before its first event, and stops with NOT_FRONT otherwise.
  // Linux asks the window system in the callers instead. With no browser
  // process to compare with, stop the same way, so the callers click through
  // the browser.
  let pid: number;
  try {
    pid = browserPid();
  } catch {
    return Promise.reject(new Error(`${NOT_FRONT}: no browser process to check`));
  }
  return process.platform === "darwin"
    ? clickViaCgEvent(path, button, modifiers, frontAppCheckJxa(pid))
    : clickViaSendInput(path, button, modifiers, foregroundCheckPowerShell(pid));
}
