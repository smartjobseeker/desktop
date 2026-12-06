/**
 * The three key stores, with a stand-in for the tool each one runs, and the
 * runner itself against real processes.
 *
 * What a tool does with these commands on its own system is not decided
 * here: `key-store.real.test.ts` runs them for real where it is asked to.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DPAPI_PROTECT,
  DPAPI_UNPROTECT,
  linuxSecretService,
  macKeychain,
  platformKeyStore,
  runTool,
  windowsDataProtection,
  type RunTool,
} from "../key-store";

const TEXT = Buffer.from(JSON.stringify({ apiToken: "sjs_key", apiTokens: {} })).toString("base64");

interface Call {
  command: string;
  args: string[];
  stdin?: string;
}

function recorder(answer: (call: Call) => string = () => ""): { run: RunTool; calls: Call[] } {
  const calls: Call[] = [];
  const run: RunTool = async (command, args, options) => {
    const call = { command, args, stdin: options?.stdin };
    calls.push(call);
    return answer(call);
  };
  return { run, calls };
}

function everyArg(calls: Call[]): string {
  return calls.flatMap((c) => [c.command, ...c.args]).join(" ");
}

describe("the macOS keychain", () => {
  it("is given the keys on stdin, never on the command line", async () => {
    const { run, calls } = recorder();

    assert.equal(await macKeychain(run).put(TEXT), "");

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.command, "/usr/bin/security");
    assert.deepEqual(calls[0]!.args, ["-i"]);
    assert.equal(
      calls[0]!.stdin,
      `add-generic-password -U -a device-keys -s sjs-desktop -w ${TEXT}\n`,
    );
    assert.equal(everyArg(calls).includes(TEXT), false);
  });

  it("reads them back from the same entry", async () => {
    const { run, calls } = recorder(() => `${TEXT}\n`);

    assert.equal(await macKeychain(run).get(""), TEXT);

    assert.deepEqual(calls[0]!.args, [
      "find-generic-password",
      "-a",
      "device-keys",
      "-s",
      "sjs-desktop",
      "-w",
    ]);
  });

  it("refuses a text that is not one plain word", async () => {
    const { run, calls } = recorder();

    await assert.rejects(macKeychain(run).put('x" -A "y'), /not base64/);
    await assert.rejects(macKeychain(run).put("two words"), /not base64/);
    await assert.rejects(macKeychain(run).put("line\nbreak"), /not base64/);
    assert.equal(calls.length, 0);
  });
});

describe("Windows data protection", () => {
  it("has scripts of one line without a double quote", () => {
    for (const script of [DPAPI_PROTECT, DPAPI_UNPROTECT]) {
      assert.equal(script.includes('"'), false);
      assert.equal(script.includes("\n"), false);
      assert.match(script, /^\$ErrorActionPreference = 'Stop'; /);
      assert.match(script, /DataProtectionScope\]::CurrentUser/);
    }
  });

  it("is given the keys on stdin and hands back the protected text to keep", async () => {
    const { run, calls } = recorder(() => "AQAAANCMnd8=\r\n");

    assert.equal(await windowsDataProtection(run).put(TEXT), "AQAAANCMnd8=");

    assert.equal(calls[0]!.command, "powershell");
    assert.deepEqual(calls[0]!.args, ["-NoProfile", "-NonInteractive", "-Command", DPAPI_PROTECT]);
    assert.equal(calls[0]!.stdin, TEXT);
    assert.equal(everyArg(calls).includes(TEXT), false);
  });

  it("turns the protected text back into the keys", async () => {
    const { run, calls } = recorder(() => TEXT);

    assert.equal(await windowsDataProtection(run).get("AQAAANCMnd8="), TEXT);

    assert.deepEqual(calls[0]!.args, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      DPAPI_UNPROTECT,
    ]);
    assert.equal(calls[0]!.stdin, "AQAAANCMnd8=");
  });

  it("refuses an answer that is not a protected text", async () => {
    const { run } = recorder(() => "Add-Type : Cannot find the assembly");

    await assert.rejects(windowsDataProtection(run).put(TEXT), /not base64/);
  });
});

describe("the Linux secret service", () => {
  it("is given the keys on stdin", async () => {
    const { run, calls } = recorder();

    assert.equal(await linuxSecretService(run).put(TEXT), "");

    assert.equal(calls[0]!.command, "secret-tool");
    assert.deepEqual(calls[0]!.args, [
      "store",
      "--label=Smart Job Seeker device keys",
      "service",
      "sjs-desktop",
      "account",
      "device-keys",
    ]);
    assert.equal(calls[0]!.stdin, TEXT);
  });

  it("looks them up and clears them under the same names", async () => {
    const { run, calls } = recorder(() => TEXT);
    const store = linuxSecretService(run);

    assert.equal(await store.get(""), TEXT);
    await store.remove();

    assert.deepEqual(calls[0]!.args, [
      "lookup",
      "service",
      "sjs-desktop",
      "account",
      "device-keys",
    ]);
    assert.deepEqual(calls[1]!.args, ["clear", "service", "sjs-desktop", "account", "device-keys"]);
  });
});

describe("the store of a system", () => {
  it("is the one that system has", () => {
    assert.equal(platformKeyStore("darwin")?.name, "keychain");
    assert.equal(platformKeyStore("win32")?.name, "dpapi");
    assert.equal(platformKeyStore("linux")?.name, "secret-service");
    assert.equal(platformKeyStore("freebsd"), null);
  });
});

describe("the tool runner", () => {
  const node = process.execPath;

  it("passes stdin in and hands stdout back", async () => {
    const script = "process.stdin.on('data', d => process.stdout.write(String(d).toUpperCase()))";

    assert.equal(await runTool(node, ["-e", script], { stdin: "abc" }), "ABC");
  });

  it("rejects on a non-zero exit, with what the tool said and not what it printed", async () => {
    const script =
      "process.stdout.write('the-keys'); process.stderr.write('locked'); process.exit(3)";

    await assert.rejects(runTool(node, ["-e", script]), (err: Error) => {
      assert.match(err.message, /exit 3: locked/);
      assert.equal(err.message.includes("the-keys"), false);
      return true;
    });
  });

  it("rejects when the tool is not installed", async () => {
    await assert.rejects(runTool("sjs-no-such-tool", []), /ENOENT/);
  });

  it("gives up on a tool that does not answer", async () => {
    await assert.rejects(
      runTool(node, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 200 }),
      /no answer in time/,
    );
  });

  it("survives a tool that exits without reading its input", async () => {
    assert.equal(
      await runTool(node, ["-e", "process.exit(0)"], { stdin: "x".repeat(200_000) }),
      "",
    );
  });
});
