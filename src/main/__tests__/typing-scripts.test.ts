/**
 * What typing, clearing and Enter send: the question whether the browser is
 * in front goes before every keystroke, right after whatever takes time to
 * set up, and a stop says how much went in.
 *
 * These cases pin the order of the scripts. The Windows ones were also run,
 * on 2026-12-29, in PowerShell 7 on Linux with stand-ins for the two parts
 * only Windows has (the foreground window's owner, and SendKeys): with the
 * browser in front every key went out, all 2,000 of a 2,000-character text
 * included; a stop in the middle sent no further key; and the count read back
 * from PowerShell's own error output. Nothing was typed on Windows, and none
 * was run on a Mac.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NOT_FRONT,
  foregroundCheckPowerShell,
  foregroundRecheckPowerShell,
  frontAppCheckAppleScript,
  typedBeforeNotFront,
} from "../front-app-guard";
import {
  WINDOWS_SCRIPT_LIMIT,
  cdpClearKeyEvents,
  osascriptClearScript,
  osascriptEnterScript,
  osascriptTypingScript,
  sendKeysClearScript,
  sendKeysEnterScript,
  sendKeysTypingScript,
  typeCharByChar,
  type CharByCharSteps,
} from "../typing-scripts";

const PID = 4242;
const macCheck = frontAppCheckAppleScript(PID);
const windowsCheck = foregroundCheckPowerShell(PID);
const send = (literal: string) => `[System.Windows.Forms.SendKeys]::SendWait(${literal})`;
const LOAD = "Add-Type -AssemblyName System.Windows.Forms; ";

describe("typing on macOS", () => {
  it("builds the lists first, then asks, then types a key at a time, asking before each", () => {
    assert.equal(
      osascriptTypingScript("abc", 0, PID),
      [
        'set sjsKeys to {"a", "b", "c"}',
        "set sjsPauses to {0.000, 0.000}",
        'tell application "System Events"',
        macCheck,
        "repeat with i from 1 to 3",
        "if i > 1 then",
        "delay (item (i - 1) of sjsPauses)",
        frontAppCheckAppleScript(PID, { counter: "(i - 1)" }),
        "end if",
        "keystroke (item i of sjsKeys)",
        "end repeat",
        "end tell",
      ].join("\n"),
    );
  });

  it("pauses about the pace asked between keys, in seconds", () => {
    const pauses = osascriptTypingScript("abcd", 75, PID).match(
      /^set sjsPauses to \{(.*)\}$/m,
    )?.[1];
    const seconds = pauses?.split(", ").map(Number) ?? [];
    assert.equal(seconds.length, 3);
    for (const s of seconds) assert.ok(s >= 0.045 && s <= 0.105, `${s}`);
  });

  it("types a quote and a backslash as themselves", () => {
    assert.match(osascriptTypingScript('"\\', 0, PID), /^set sjsKeys to \{"\\"", "\\\\"\}$/m);
  });

  it("grows by a few characters per character typed", () => {
    const short = osascriptTypingScript("a".repeat(10), 75, PID).length;
    const long = osascriptTypingScript("a".repeat(1010), 75, PID).length;
    // A check written out per key took about 330 more.
    assert.ok((long - short) / 1000 < 20, `${(long - short) / 1000} per character`);
  });
});

describe("clearing on macOS", () => {
  it("asks before select-all and again before the delete", () => {
    assert.equal(
      osascriptClearScript(PID),
      [
        'tell application "System Events"',
        macCheck,
        'keystroke "a" using command down',
        "delay 0.05",
        frontAppCheckAppleScript(PID, 1),
        "key code 51",
        "end tell",
      ].join("\n"),
    );
  });
});

describe("Enter on macOS", () => {
  it("asks right before the key", () => {
    assert.equal(
      osascriptEnterScript(PID),
      ['tell application "System Events"', macCheck, "key code 36", "end tell"].join("\n"),
    );
  });
});

describe("typing on Windows", () => {
  const script = sendKeysTypingScript("ab+", 0, PID);

  it("loads SendKeys and builds the lists first, then asks, then types a key at a time", () => {
    assert.equal(
      script,
      LOAD +
        "$sjsKeys = @('a', 'b', '{+}'); " +
        "$sjsPauses = @(0, 0); " +
        windowsCheck +
        "for ($i = 0; $i -lt 3; $i++) { " +
        "if ($i -gt 0) { Start-Sleep -Milliseconds ($sjsPauses[$i - 1]); " +
        `${foregroundRecheckPowerShell(PID, { counter: "$i" })} }; ` +
        `${send("$sjsKeys[$i]")} }`,
    );
  });

  it("asks before every key but the first inside the loop, after the first check", () => {
    const loop = script.slice(script.indexOf("for ("));
    assert.ok(script.indexOf(windowsCheck) < script.indexOf("for ("));
    assert.ok(loop.indexOf("SJS_NOT_FRONT after ' + $i") < loop.indexOf("SendWait"));
  });

  it("pauses about the pace asked between keys, in milliseconds", () => {
    const pauses = sendKeysTypingScript("abcd", 75, PID).match(/\$sjsPauses = @\(([^)]*)\)/)?.[1];
    const ms = pauses?.split(", ").map(Number) ?? [];
    assert.equal(ms.length, 3);
    for (const m of ms) assert.ok(m >= 45 && m <= 105, `${m}`);
  });

  it("holds no double quote for a plain text, which a Windows command line would mangle", () => {
    assert.equal(script.includes('"'), false);
  });

  it("fits a text of 2,000 characters in one command line", () => {
    const text = "The quick brown fox, (jumps) over the lazy dog's back+ "
      .repeat(37)
      .slice(0, 2000);
    assert.equal(text.length, 2000);
    const long = sendKeysTypingScript(text, 75, PID);
    assert.ok(long.length < WINDOWS_SCRIPT_LIMIT, `${long.length}`);
  });

  it("does not read as a stop after a count in its own text, which an error quotes", () => {
    assert.equal(typedBeforeNotFront(sendKeysTypingScript("abcdef", 75, PID)), 0);
  });
});

describe("clearing on Windows", () => {
  it("loads SendKeys first, asks before select-all and again before the delete", () => {
    assert.equal(
      sendKeysClearScript(PID),
      LOAD +
        windowsCheck +
        `${send("'^a'")}; Start-Sleep -Milliseconds 50; ` +
        `${foregroundRecheckPowerShell(PID, 1)}; ${send("'{BACKSPACE}'")}`,
    );
  });
});

describe("Enter on Windows", () => {
  it("loads SendKeys first and asks right before the key", () => {
    assert.equal(sendKeysEnterScript(PID), LOAD + windowsCheck + send("'~'"));
  });
});

/** Linux's steps, with the browser in front for the first `inFrontFor` questions. */
function steps(inFrontFor = Number.POSITIVE_INFINITY) {
  const events: string[] = [];
  let asked = 0;
  const s: CharByCharSteps = {
    type: async (char) => {
      events.push(`type ${char}`);
    },
    stillInFront: async () => {
      events.push("ask");
      return ++asked <= inFrontFor;
    },
    pause: async () => {
      events.push("pause");
    },
  };
  return { s, events };
}

describe("typing on Linux", () => {
  it("asks right before every character, the first included", async () => {
    const { s, events } = steps();
    await typeCharByChar("abc", s);
    assert.deepEqual(events, ["ask", "type a", "pause", "ask", "type b", "pause", "ask", "type c"]);
  });

  it("stops at the first character the browser no longer has the keyboard for", async () => {
    const { s, events } = steps(2);
    const stopped = await typeCharByChar("abcd", s).catch((err: unknown) => err);

    assert.deepEqual(events, ["ask", "type a", "pause", "ask", "type b", "pause", "ask"]);
    assert.equal((stopped as Error).message, `${NOT_FRONT} after 2`);
  });

  it("types nothing when the browser lost the keyboard before the first character", async () => {
    const { s, events } = steps(0);
    const stopped = await typeCharByChar("ab", s).catch((err: unknown) => err);

    assert.deepEqual(events, ["ask"]);
    assert.equal(typedBeforeNotFront(stopped), 0);
  });

  it("counts what went in so that the rest of the text is what is left", async () => {
    // An emoji is two units of a JavaScript string and one character to xdotool.
    const text = "\u{1F600}ab";
    const { s, events } = steps(1);
    const stopped = await typeCharByChar(text, s).catch((err: unknown) => err);

    assert.deepEqual(events, ["ask", "type \u{1F600}", "pause", "ask"]);
    assert.equal(text.slice(typedBeforeNotFront(stopped)), "ab");
  });

  it("types nothing for an empty text", async () => {
    const { s, events } = steps();
    await typeCharByChar("", s);
    assert.deepEqual(events, []);
  });
});

describe("clearing through the browser", () => {
  const { selectAll, remove } = cdpClearKeyEvents();

  it("sends the editing commands themselves, which no system maps differently", () => {
    assert.deepEqual(
      selectAll.map((event) => event.commands),
      [["selectAll"], undefined],
    );
    assert.deepEqual(
      remove.map((event) => event.commands),
      [["deleteBackward"], undefined],
    );
  });

  it("holds no modifier key, which would make it a system's shortcut", () => {
    for (const event of [...selectAll, ...remove]) assert.equal(event.modifiers, undefined);
  });

  it("releases every key it presses", () => {
    assert.deepEqual(
      [...selectAll, ...remove].map((event) => event.type),
      ["rawKeyDown", "keyUp", "rawKeyDown", "keyUp"],
    );
  });
});
