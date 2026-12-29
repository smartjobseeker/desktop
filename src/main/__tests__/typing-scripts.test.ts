/**
 * What typing and clearing send: the question whether the browser is in
 * front goes before every keystroke, and a stop says how much went in.
 *
 * These cases pin the order of the scripts. The Windows ones were also run,
 * on 2026-12-29, in PowerShell 7 on Linux with stand-ins for the two parts
 * only Windows has (the foreground window's owner, and SendKeys): a stop in
 * the middle sent no further key, and the count read back from PowerShell's
 * own error output. Nothing was typed on Windows, and none was run on a Mac.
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
  cdpClearKeyEvents,
  osascriptClearScript,
  osascriptTypingScript,
  sendKeysClearScript,
  sendKeysTypingScript,
  typeCharByChar,
  type CharByCharSteps,
} from "../typing-scripts";

const PID = 4242;
const macCheck = (typed?: number) => frontAppCheckAppleScript(PID, typed);
const send = (literal: string) => `[System.Windows.Forms.SendKeys]::SendWait(${literal})`;

describe("typing on macOS", () => {
  it("asks before every keystroke, and each later check says how much went in", () => {
    assert.equal(
      osascriptTypingScript("abc", 0, PID),
      [
        'tell application "System Events"',
        macCheck(),
        'keystroke "a"',
        macCheck(1),
        'keystroke "b"',
        macCheck(2),
        'keystroke "c"',
        "end tell",
      ].join("\n"),
    );
  });

  it("asks after the pause, right before the key it guards", () => {
    const script = osascriptTypingScript("ab", 75, PID);
    const afterPause = script.match(/\ndelay 0\.\d{3}\n([\s\S]*)\nend tell$/)?.[1];
    assert.equal(afterPause, `${macCheck(1)}\nkeystroke "b"`);
  });

  it("types a quote and a backslash as themselves", () => {
    const script = osascriptTypingScript('"\\', 0, PID);
    assert.match(script, /^keystroke "\\""$/m);
    assert.match(script, /^keystroke "\\\\"$/m);
  });
});

describe("clearing on macOS", () => {
  it("asks before select-all and again before the delete", () => {
    assert.equal(
      osascriptClearScript(PID),
      [
        'tell application "System Events"',
        macCheck(),
        'keystroke "a" using command down',
        "delay 0.05",
        macCheck(1),
        "key code 51",
        "end tell",
      ].join("\n"),
    );
  });
});

describe("typing on Windows", () => {
  const script = sendKeysTypingScript("abc", 0, PID);

  it("adds the check's type once, then asks before every later key", () => {
    assert.equal(
      script,
      `${foregroundCheckPowerShell(PID)}Add-Type -AssemblyName System.Windows.Forms; ` +
        [
          send("'a'"),
          foregroundRecheckPowerShell(PID, 1),
          send("'b'"),
          foregroundRecheckPowerShell(PID, 2),
          send("'c'"),
        ].join("; "),
    );
  });

  it("counts in each check the keys sent before it", () => {
    const long = sendKeysTypingScript("abcdefghij", 40, PID);
    const order = [...long.matchAll(/SendWait|SJS_NOT_FRONT after ' \+ (\d+)/g)];
    let sent = 0;
    for (const [word, typed] of order) {
      if (word === "SendWait") sent++;
      else assert.equal(Number(typed), sent);
    }
    assert.equal(sent, 10);
  });

  it("holds no double quote for a plain text, which a Windows command line would mangle", () => {
    assert.equal(script.includes('"'), false);
  });
});

describe("clearing on Windows", () => {
  it("asks before select-all and again before the delete", () => {
    assert.equal(
      sendKeysClearScript(PID),
      `${foregroundCheckPowerShell(PID)}Add-Type -AssemblyName System.Windows.Forms; ` +
        `${send("'^a'")}; Start-Sleep -Milliseconds 50; ` +
        `${foregroundRecheckPowerShell(PID, 1)}; ${send("'{BACKSPACE}'")}`,
    );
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
  it("asks before every character but the first, which its caller asked about", async () => {
    const { s, events } = steps();
    await typeCharByChar("abc", s);
    assert.deepEqual(events, ["type a", "pause", "ask", "type b", "pause", "ask", "type c"]);
  });

  it("stops at the first character the browser no longer has the keyboard for", async () => {
    const { s, events } = steps(1);
    const stopped = await typeCharByChar("abcd", s).catch((err: unknown) => err);

    assert.deepEqual(events, ["type a", "pause", "ask", "type b", "pause", "ask"]);
    assert.equal((stopped as Error).message, `${NOT_FRONT} after 2`);
  });

  it("counts what went in so that the rest of the text is what is left", async () => {
    // An emoji is two units of a JavaScript string and one character to xdotool.
    const text = "\u{1F600}ab";
    const { s, events } = steps(0);
    const stopped = await typeCharByChar(text, s).catch((err: unknown) => err);

    assert.deepEqual(events, ["type \u{1F600}", "pause", "ask"]);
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
