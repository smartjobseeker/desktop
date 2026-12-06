/**
 * The scripts that click at screen coordinates on macOS and Windows.
 *
 * These cases pin what can be decided from the text: the front-app check
 * comes before the first event, and the Windows script is one line without a
 * double quote. That PowerShell parses the Windows script and compiles its
 * type was checked in a PowerShell container; neither script has clicked
 * anything on its own system.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NOT_FRONT, foregroundCheckPowerShell, frontAppCheckJxa } from "../front-app-guard";
import { cgEventClickScript, sendInputClickScript } from "../os-click-scripts";

const path = [
  { x: 10.4, y: 20.6 },
  { x: 300, y: 400 },
];

describe("the Windows click script", () => {
  const check = foregroundCheckPowerShell(4242);
  const script = sendInputClickScript(path, "left", ["Control", "Shift"], check);

  it("is one line without a double quote, as a Windows command line needs", () => {
    assert.equal(script.includes('"'), false);
    assert.equal(script.includes("\n"), false);
    // The here-string this replaced was never valid PowerShell.
    assert.equal(script.includes("@"), false);
  });

  it("checks the app in front before anything else", () => {
    assert.equal(script.startsWith(check), true);
  });

  it("stops with the marker, before any event, when its type does not compile", () => {
    const prepare = script.indexOf("Add-Type -Namespace SJS -Name Mouse");
    const firstEvent = script.search(/\[SJS\.Mouse\]::/);
    assert.ok(prepare > 0 && prepare < firstEvent);
    assert.match(
      script,
      new RegExp(`catch \\{ throw \\('${NOT_FRONT}: could not prepare the click: '`),
    );
  });

  it("holds the modifiers down around the click and lets go in reverse order", () => {
    const events = script.slice(script.search(/\[SJS\.Mouse\]::/)).split("; ");
    assert.deepEqual(events, [
      "[SJS.Mouse]::keybd_event(17, 0, 0, [IntPtr]::Zero)",
      "[SJS.Mouse]::keybd_event(16, 0, 0, [IntPtr]::Zero)",
      "[void][SJS.Mouse]::SetCursorPos(10, 21)",
      "[void][SJS.Mouse]::SetCursorPos(300, 400)",
      "[SJS.Mouse]::mouse_event(2, 0, 0, 0, [IntPtr]::Zero)",
      "Start-Sleep -Milliseconds 30",
      "[SJS.Mouse]::mouse_event(4, 0, 0, 0, [IntPtr]::Zero)",
      "[SJS.Mouse]::keybd_event(16, 0, 2, [IntPtr]::Zero)",
      "[SJS.Mouse]::keybd_event(17, 0, 2, [IntPtr]::Zero)",
    ]);
  });

  it("uses the flags of the button asked for", () => {
    assert.match(
      sendInputClickScript(path, "right", [], check),
      /mouse_event\(8, .*mouse_event\(16, /,
    );
    assert.match(
      sendInputClickScript(path, "middle", [], check),
      /mouse_event\(32, .*mouse_event\(64, /,
    );
  });
});

describe("the macOS click script", () => {
  const check = frontAppCheckJxa(4242);
  const script = cgEventClickScript(path, "left", ["Meta"], check);

  it("checks the app in front before the first event is posted", () => {
    const at = script.indexOf(check);
    assert.ok(at >= 0);
    // Every call that posts an event comes after the check; the two function
    // declarations that contain CGEventPost are only run by those calls.
    const firstCall = script.search(/^\s*post(Key)?\(/m);
    assert.ok(firstCall > at);
    assert.equal(script.slice(0, at).trim(), "");
  });

  it("is JavaScript that parses", () => {
    assert.doesNotThrow(() => new Function("ObjC", "$", script));
  });

  it("posts nothing when the check stops it", () => {
    const posted: unknown[] = [];
    const bridge = Object.assign(() => null, {
      NSWorkspace: { sharedWorkspace: { frontmostApplication: { processIdentifier: 17 } } },
      CGEventCreateMouseEvent: () => ({}),
      CGEventCreateKeyboardEvent: () => ({}),
      CGEventPost: (...args: unknown[]) => posted.push(args),
    });
    assert.throws(
      () => new Function("ObjC", "$", script)({ import: () => undefined }, bridge),
      new RegExp(NOT_FRONT),
    );
    assert.equal(posted.length, 0);
  });

  it("posts the modifier, the moves and the click when the browser is in front", () => {
    const posted: unknown[] = [];
    const bridge = Object.assign(() => null, {
      NSWorkspace: { sharedWorkspace: { frontmostApplication: { processIdentifier: 4242 } } },
      CGEventCreateMouseEvent: (_s: unknown, type: unknown, point: unknown) => ({ type, point }),
      CGEventCreateKeyboardEvent: (_s: unknown, key: unknown, down: unknown) => ({ key, down }),
      CGEventPost: (_tap: unknown, event: unknown) => posted.push(event),
      kCGEventMouseMoved: "moved",
      kCGEventLeftMouseDown: "down",
      kCGEventLeftMouseUp: "up",
    });
    new Function("ObjC", "$", script)({ import: () => undefined }, bridge);
    assert.deepEqual(posted, [
      { key: 0x37, down: true },
      { type: "moved", point: { x: 10, y: 21 } },
      { type: "moved", point: { x: 300, y: 400 } },
      { type: "moved", point: { x: 300, y: 400 } },
      { type: "down", point: { x: 300, y: 400 } },
      { type: "up", point: { x: 300, y: 400 } },
      { key: 0x37, down: false },
    ]);
  });
});
