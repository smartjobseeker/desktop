/**
 * The key store of the system this runs on, for real: store a text, read it
 * back, forget it.
 *
 * Off unless `SJS_TEST_REAL_KEY_STORE=1`, because it writes to the keychain
 * of whoever runs it (under an entry of its own, removed at the end). CI
 * sets it on Windows and macOS, the two systems the scripts in
 * `key-store.ts` cannot be run on from a Linux desk.
 */

import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import { linuxSecretService, macKeychain, runTool, windowsDataProtection } from "../key-store";

const enabled = process.env.SJS_TEST_REAL_KEY_STORE === "1";
const ENTRY = "device-keys-test";

function realStore() {
  const platform = os.platform();
  if (platform === "darwin") return macKeychain(runTool, ENTRY);
  if (platform === "win32") return windowsDataProtection();
  return linuxSecretService(runTool, ENTRY);
}

function sample(): string {
  const keys = {
    apiToken: `sjs_${Date.now()}`,
    apiTokens: { production: "sjs_" + "k".repeat(64) },
  };
  return Buffer.from(JSON.stringify(keys)).toString("base64");
}

describe("the real key store of this system", { skip: !enabled }, () => {
  it("gives back what was put in, and the newer text after a second put", async () => {
    const store = realStore();
    const first = sample();

    const kept = await store.put(first);
    assert.equal(await store.get(kept), first);

    const second = sample() + "AAAA";
    const keptAgain = await store.put(second);
    assert.equal(await store.get(keptAgain), second);

    await store.remove();
  });

  it("has nothing to give after it was told to forget", async () => {
    const store = realStore();
    if (store.name === "dpapi") {
      // Nothing is kept outside the settings file there. What can be said:
      // a text Windows did not protect is refused.
      await assert.rejects(store.get("AAAA"));
      return;
    }
    await store.put(sample());
    await store.remove();

    await assert.rejects(store.get(""));
  });
});
