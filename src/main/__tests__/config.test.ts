/**
 * The settings file, which holds the device keys, in a scratch home directory.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadConfig, saveConfig, type AppConfig } from "../config";

const posix = os.platform() !== "win32";
let home: string;
let realHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "config-test-"));
  realHome = process.env.HOME;
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = realHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function settingsFile(): string {
  return os.platform() === "darwin"
    ? path.join(home, "Library", "Application Support", "sjs-desktop", "config.json")
    : path.join(home, ".config", "sjs-desktop", "config.json");
}

const settings: AppConfig = {
  server: "production",
  serverUrl: "wss://example.com/tunnel",
  apiToken: "device-key",
  apiTokens: { production: "device-key" },
  autoConnect: false,
  headed: true,
  autoReconnect: true,
};

// No key store in these cases (`null`): the keys stay in the file, and a test
// never touches the keychain of whoever runs it. `key-storage.test.ts` has
// the cases with a store.
describe("the settings file", { skip: !posix }, () => {
  it("is readable by its owner only", async () => {
    await saveConfig(settings, null);

    assert.equal(fs.statSync(settingsFile()).mode & 0o777, 0o600);
    assert.equal((await loadConfig(null)).apiToken, "device-key");
  });

  it("is closed on the next save when an earlier version left it open", async () => {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), "{}", { mode: 0o644 });
    fs.chmodSync(settingsFile(), 0o644);

    await saveConfig(settings, null);

    assert.equal(fs.statSync(settingsFile()).mode & 0o777, 0o600);
  });
});
