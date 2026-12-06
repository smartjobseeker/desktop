/**
 * The check that goes in front of keystroke scripts on macOS and Windows.
 *
 * These cases pin the text of the two checks. Whether each does its job is
 * decided by its own system: the PowerShell one was parsed and compiled in a
 * PowerShell container, and neither was run on Windows or macOS.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NOT_FRONT, foregroundCheckPowerShell, frontAppCheckAppleScript } from "../front-app-guard";

describe("the macOS check", () => {
  it("stops the script unless the browser's process is the app in front", () => {
    assert.equal(
      frontAppCheckAppleScript(4242),
      'if (unix id of first application process whose frontmost is true) is not 4242 then error "SJS_NOT_FRONT"',
    );
  });
});

describe("the Windows check", () => {
  const script = foregroundCheckPowerShell(4242);

  it("compares the owner of the foreground window with the browser's process", () => {
    assert.match(script, /GetForegroundWindow\(\), \[ref\]\$front\)/);
    assert.match(script, /if \(\$front -ne 4242\) \{ throw 'SJS_NOT_FRONT' \}; $/);
  });

  it("holds no double quote, which a Windows command line would mangle", () => {
    assert.equal(script.includes('"'), false);
  });

  it("can be followed by the keystrokes as it is", () => {
    assert.equal(script.endsWith("; "), true);
  });
});

describe("both", () => {
  it("name the same marker, which the caller's log shows", () => {
    assert.equal(frontAppCheckAppleScript(1).includes(NOT_FRONT), true);
    assert.equal(foregroundCheckPowerShell(1).includes(NOT_FRONT), true);
  });

  it("refuse to be built without a real process id", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => frontAppCheckAppleScript(bad), /no browser process/);
      assert.throws(() => foregroundCheckPowerShell(bad), /no browser process/);
    }
  });
});
