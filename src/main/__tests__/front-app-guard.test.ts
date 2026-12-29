/**
 * The check that goes in front of keystroke and click scripts on macOS and
 * Windows.
 *
 * These cases pin the text of the checks. Whether each does its job is
 * decided by its own system: the PowerShell one was parsed and compiled in a
 * PowerShell container, and none was run on Windows or macOS.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NOT_FRONT,
  foregroundCheckPowerShell,
  foregroundRecheckPowerShell,
  frontAppCheckAppleScript,
  frontAppCheckJxa,
  stoppedNotFront,
  typedBeforeNotFront,
} from "../front-app-guard";

describe("the macOS check", () => {
  it("stops the script unless the browser's process is the app in front", () => {
    assert.equal(
      frontAppCheckAppleScript(4242),
      'if (unix id of first application process whose frontmost is true) is not 4242 then error "SJS_NOT_FRONT"',
    );
  });

  it("says in its error how many characters went in, when asked in the middle of a text", () => {
    assert.equal(
      frontAppCheckAppleScript(4242, 3),
      [
        "try",
        "set sjsFront to unix id of first application process whose frontmost is true",
        "on error sjsReason",
        'error "SJS_NOT_FRONT after " & 3 & ": could not ask: " & sjsReason',
        "end try",
        'if sjsFront is not 4242 then error "SJS_NOT_FRONT after " & 3',
      ].join("\n"),
    );
  });
});

describe("the macOS check in a loop", () => {
  it("takes the count from the script's own counter", () => {
    const check = frontAppCheckAppleScript(4242, { counter: "(i - 1)" });
    assert.match(check, /^if sjsFront is not 4242 then error "SJS_NOT_FRONT after " & \(i - 1\)$/m);
    assert.match(check, /^error "SJS_NOT_FRONT after " & \(i - 1\) & ": could not ask: "/m);
  });
});

describe("the Windows check", () => {
  const script = foregroundCheckPowerShell(4242);

  it("compares the owner of the foreground window with the browser's process", () => {
    assert.match(script, /GetForegroundWindow\(\), \[ref\]\$front\)/);
    assert.match(script, /if \(\$front -ne 4242\) \{ throw 'other app in front' \}/);
  });

  it("stops with the marker when another app is in front and when the check cannot run", () => {
    // Everything sits in one try, and its catch rethrows with the marker.
    assert.match(script, /^try \{ .* \} catch \{ throw \('SJS_NOT_FRONT: ' \+ \$_\) \}; $/);
  });

  it("holds no double quote, which a Windows command line would mangle", () => {
    assert.equal(script.includes('"'), false);
  });

  it("can be followed by the keystrokes as it is", () => {
    assert.equal(script.endsWith("; "), true);
  });
});

describe("the Windows check in the middle of a text", () => {
  const recheck = foregroundRecheckPowerShell(4242, 3);

  it("makes the same comparison as the first check, with the type that one added", () => {
    const comparison = recheck.match(/^try \{ (.*) \} catch/)?.[1];
    assert.ok(comparison);
    assert.equal(foregroundCheckPowerShell(4242).includes(comparison), true);
    assert.equal(recheck.includes("Add-Type"), false);
  });

  it("stops with the marker and how many characters went in, also when it cannot run", () => {
    assert.match(recheck, /\} catch \{ throw \('SJS_NOT_FRONT after ' \+ 3 \+ ': ' \+ \$_\) \}$/);
  });

  it("takes the count from the script's own counter, for a loop", () => {
    assert.match(
      foregroundRecheckPowerShell(4242, { counter: "$i" }),
      /\} catch \{ throw \('SJS_NOT_FRONT after ' \+ \$i \+ ': ' \+ \$_\) \}$/,
    );
  });

  it("does not read as a stop after a count in its own text, which an error quotes", () => {
    assert.equal(typedBeforeNotFront(recheck), 0);
  });

  it("holds no double quote", () => {
    assert.equal(recheck.includes('"'), false);
  });
});

describe("the macOS check for click scripts", () => {
  const script = frontAppCheckJxa(4242);

  it("compares the frontmost app's process with the browser's", () => {
    assert.match(script, /frontmostApplication\.processIdentifier/);
    assert.match(script, /if \(sjsFront !== 4242\) \{ throw new Error\("SJS_NOT_FRONT"\); \}$/);
  });

  it("stops with the marker when it cannot ask", () => {
    assert.match(
      script,
      /catch \(e\) \{ throw new Error\("SJS_NOT_FRONT: could not ask: " \+ e\); \}/,
    );
  });

  it("is JavaScript that parses, with the app in front decided by one comparison", () => {
    // Run it with a stand-in for the bridge: in front, not in front, cannot ask.
    const run = (front: () => unknown) =>
      new Function("ObjC", "$", script)(
        { import: () => undefined },
        {
          NSWorkspace: {
            sharedWorkspace: {
              get frontmostApplication() {
                return { processIdentifier: front() };
              },
            },
          },
        },
      );
    assert.doesNotThrow(() => run(() => 4242));
    assert.throws(() => run(() => 17), /^Error: SJS_NOT_FRONT$/);
    assert.throws(() => run(() => ({})), /^Error: SJS_NOT_FRONT$/);
    assert.throws(
      () =>
        run(() => {
          throw new Error("no bridge");
        }),
      /SJS_NOT_FRONT: could not ask/,
    );
  });
});

describe("typedBeforeNotFront", () => {
  it("reads how much went in from the error each system's script ends with", () => {
    // osascript ends its message with the error's number; PowerShell with the reason.
    assert.equal(
      typedBeforeNotFront(
        new Error("osascript exit 1: 0:512: execution error: SJS_NOT_FRONT after 12 (-2700)"),
      ),
      12,
    );
    assert.equal(
      typedBeforeNotFront(
        new Error("powershell exit 1: SJS_NOT_FRONT after 7: other app in front\nAt line:1"),
      ),
      7,
    );
    assert.equal(typedBeforeNotFront(new Error("SJS_NOT_FRONT after 2")), 2);
  });

  it("is 0 when the first check stopped the script, and for any other failure", () => {
    assert.equal(typedBeforeNotFront(new Error("osascript exit 1: SJS_NOT_FRONT (-2700)")), 0);
    assert.equal(typedBeforeNotFront(new Error("powershell exit 1: SJS_NOT_FRONT: boom")), 0);
    assert.equal(typedBeforeNotFront(new Error("osascript exit 1: not allowed")), 0);
    assert.equal(typedBeforeNotFront(undefined), 0);
  });

  it("is still a stop at the check", () => {
    assert.equal(stoppedNotFront(new Error("SJS_NOT_FRONT after 2")), true);
  });
});

describe("stoppedNotFront", () => {
  it("recognises a script that stopped at the check, from its error text", () => {
    assert.equal(stoppedNotFront(new Error("osascript click exit 1: Error: SJS_NOT_FRONT")), true);
    assert.equal(stoppedNotFront(new Error("powershell click exit 1: SJS_NOT_FRONT: boom")), true);
    assert.equal(stoppedNotFront("SJS_NOT_FRONT: no browser process to check"), true);
  });

  it("leaves every other failure an error", () => {
    assert.equal(stoppedNotFront(new Error("osascript click exit 1: not allowed")), false);
    assert.equal(stoppedNotFront(undefined), false);
  });
});

describe("all three", () => {
  it("name the same marker, which the caller's log shows", () => {
    assert.equal(frontAppCheckAppleScript(1).includes(NOT_FRONT), true);
    assert.equal(foregroundCheckPowerShell(1).includes(NOT_FRONT), true);
    assert.equal(frontAppCheckJxa(1).includes(NOT_FRONT), true);
  });

  it("refuse to be built without a real process id", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => frontAppCheckAppleScript(bad), /no browser process/);
      assert.throws(() => foregroundCheckPowerShell(bad), /no browser process/);
      assert.throws(() => foregroundRecheckPowerShell(bad, 1), /no browser process/);
      assert.throws(() => frontAppCheckJxa(bad), /no browser process/);
    }
  });

  it("refuse a count that is not one of characters", () => {
    for (const bad of [-1, 1.5, Number.NaN]) {
      assert.throws(() => frontAppCheckAppleScript(1, bad), /not a count/);
      assert.throws(() => foregroundRecheckPowerShell(1, bad), /not a count/);
    }
  });
});
