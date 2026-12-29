/**
 * The scripts that click at screen coordinates on macOS and Windows, as text.
 *
 * Kept apart from the code that runs them so the text can be checked without
 * a Mac or a Windows machine: that the front-app check (front-app-guard.ts)
 * comes after everything that takes time to set up and right before the first
 * event, and that PowerShell can parse the Windows one. Asked before a slow
 * step, the answer could be stale by the click.
 */

import { NOT_FRONT } from "./front-app-guard";

type Button = "left" | "middle" | "right";
type Point = { x: number; y: number };

/**
 * macOS: a JavaScript for Automation script that posts real mouse events
 * through CoreGraphics. `frontCheck` runs after the bridge to CoreGraphics is
 * loaded, right before the first event.
 */
export function cgEventClickScript(
  path: Point[],
  button: Button,
  modifiers: string[],
  frontCheck: string,
): string {
  // Map modifier names to virtual key codes used by CGEventCreateKeyboardEvent.
  // Reference: HIToolbox/Events.h.
  const keyCodes: Record<string, number> = {
    Control: 0x3b, // kVK_Control
    Shift: 0x38, // kVK_Shift
    Alt: 0x3a, // kVK_Option
    Meta: 0x37, // kVK_Command
  };
  const buttonName = button === "left" ? "Left" : button === "right" ? "Right" : "Other"; // middle uses Other + button number 2
  const cgButtonConst =
    button === "left"
      ? "kCGMouseButtonLeft"
      : button === "right"
        ? "kCGMouseButtonRight"
        : "kCGMouseButtonCenter";

  const modKeys = modifiers.map((m) => keyCodes[m]).filter((c): c is number => c !== undefined);

  const moves = path
    .map(
      (p) =>
        `post($.kCGEventMouseMoved, ${Math.round(p.x)}, ${Math.round(p.y)}, $.${cgButtonConst});`,
    )
    .join("\n");

  const lastPoint = path[path.length - 1] ?? { x: 0, y: 0 };
  const lx = Math.round(lastPoint.x);
  const ly = Math.round(lastPoint.y);

  // JXA script. The ObjC bridge accepts plain {x, y} as CGPoint when the
  // function signature expects one — that's how struct passing works in JXA.
  // `frontCheck` runs right before the first event: see front-app-guard.ts.
  const script = `
    ObjC.import("CoreGraphics");
    function post(type, x, y, btn) {
      const ev = $.CGEventCreateMouseEvent($(), type, { x: x, y: y }, btn);
      $.CGEventPost($.kCGHIDEventTap, ev);
    }
    function postKey(keyCode, down) {
      const ev = $.CGEventCreateKeyboardEvent($(), keyCode, down);
      $.CGEventPost($.kCGHIDEventTap, ev);
    }
    ${frontCheck}
    ${modKeys.map((k) => `postKey(${k}, true);`).join("\n")}
    ${moves}
    post($.kCGEventMouseMoved, ${lx}, ${ly}, $.${cgButtonConst});
    post($.kCGEvent${buttonName}MouseDown, ${lx}, ${ly}, $.${cgButtonConst});
    post($.kCGEvent${buttonName}MouseUp, ${lx}, ${ly}, $.${cgButtonConst});
    ${modKeys
      .slice()
      .reverse()
      .map((k) => `postKey(${k}, false);`)
      .join("\n")}
  `;
  return script;
}

/**
 * Windows: a PowerShell script that moves the cursor and clicks through
 * user32. `frontCheck` runs after the script's own type is compiled, which
 * takes Windows PowerShell half a second or more, right before the first
 * event.
 *
 * One line and no double quote, because the script travels as one
 * command-line argument and Windows mangles quotes inside those; the quotes
 * the C# declaration needs are built from their character code, as in the
 * front-app check.
 *
 * Until 2026-12 this was a multi-line script with the C# in a here-string
 * whose closing `"@` was indented. PowerShell refuses that ("White space is
 * not allowed before the string terminator"), so the script never ran and
 * every OS-level click on Windows failed before it started. The script
 * below parses and its type compiles (checked in a PowerShell container on
 * Linux); it has not clicked anything on Windows yet, which is why input
 * through the system is off there until a device turns it on.
 *
 * Coordinates: SetCursorPos on a DPI-aware process expects physical px, and
 * the caller scales CSS px by the device pixel ratio first. Untested on
 * HiDPI Windows; if it lands wrong, measure like the Linux path does rather
 * than bring dpr math back into `pageToScreen`.
 */
export function sendInputClickScript(
  path: Point[],
  button: Button,
  modifiers: string[],
  frontCheck: string,
): string {
  // mouse_event flags
  const flags: Record<Button, { down: number; up: number }> = {
    left: { down: 0x0002, up: 0x0004 },
    middle: { down: 0x0020, up: 0x0040 },
    right: { down: 0x0008, up: 0x0010 },
  };
  const f = flags[button];

  // Virtual-key codes for keybd_event
  const vkCodes: Record<string, number> = {
    Control: 0x11,
    Shift: 0x10,
    Alt: 0x12,
    Meta: 0x5b,
  };
  const KEYEVENTF_KEYUP = 0x0002;
  const modVks = modifiers.map((m) => vkCodes[m]).filter((v): v is number => v !== undefined);

  const lib = "$q + 'user32.dll' + $q";
  const declaration =
    `'[DllImport(' + ${lib} + ')] public static extern bool SetCursorPos(int X, int Y); ` +
    `[DllImport(' + ${lib} + ')] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, System.IntPtr dwExtraInfo); ` +
    `[DllImport(' + ${lib} + ')] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.IntPtr dwExtraInfo);'`;
  // A type that does not compile stops the script like the front-app check
  // does, before any event, so the caller clicks through the browser.
  const prepare =
    `try { $q = [char]34; Add-Type -Namespace SJS -Name Mouse -MemberDefinition (${declaration}) } ` +
    `catch { throw ('${NOT_FRONT}: could not prepare the click: ' + $_) }`;

  const events = [
    ...modVks.map((vk) => `[SJS.Mouse]::keybd_event(${vk}, 0, 0, [IntPtr]::Zero)`),
    ...path.map((p) => `[void][SJS.Mouse]::SetCursorPos(${Math.round(p.x)}, ${Math.round(p.y)})`),
    `[SJS.Mouse]::mouse_event(${f.down}, 0, 0, 0, [IntPtr]::Zero)`,
    `Start-Sleep -Milliseconds 30`,
    `[SJS.Mouse]::mouse_event(${f.up}, 0, 0, 0, [IntPtr]::Zero)`,
    ...modVks
      .slice()
      .reverse()
      .map((vk) => `[SJS.Mouse]::keybd_event(${vk}, 0, ${KEYEVENTF_KEYUP}, [IntPtr]::Zero)`),
  ];
  // `frontCheck` ends with its own separator.
  return `${prepare}; ${frontCheck}${events.join("; ")}`;
}
