/**
 * Where the device keys rest, with a stand-in for the system's key store.
 *
 * The rule under test: the plain copy leaves the settings file only after
 * the keys were read back from the store, and nothing a store does wrong
 * loses a key that the file still had.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { keyStorage, loadConfig, saveConfig, type AppConfig } from "../config";
import type { KeyStore } from "../key-store";

const posix = os.platform() !== "win32";
let home: string;
let realHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "key-storage-test-"));
  realHome = process.env.HOME;
  process.env.HOME = home;
  delete process.env.SJS_KEYS_IN_FILE;
});

afterEach(() => {
  process.env.HOME = realHome;
  delete process.env.SJS_KEYS_IN_FILE;
  fs.rmSync(home, { recursive: true, force: true });
});

function settingsFile(): string {
  return os.platform() === "darwin"
    ? path.join(home, "Library", "Application Support", "sjs-desktop", "config.json")
    : path.join(home, ".config", "sjs-desktop", "config.json");
}

function fileText(): string {
  return fs.readFileSync(settingsFile(), "utf-8");
}

function fileJson(): Record<string, unknown> {
  return JSON.parse(fileText());
}

function writeSettings(contents: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(contents, null, 2));
}

const KEY = "sjs_secret_device_key";

const settings: AppConfig = {
  server: "production",
  serverUrl: "wss://example.com/tunnel",
  apiToken: KEY,
  apiTokens: { production: KEY },
  autoConnect: false,
  headed: true,
  autoReconnect: true,
  systemInput: false,
};

/** A key store in memory, which can be told to fail in the ways a real one might. */
function fakeStore(name: KeyStore["name"] = "keychain") {
  const state = {
    held: null as string | null,
    calls: [] as string[],
    failPut: false,
    failGet: false,
    /** Give back something else than was stored. */
    garble: false,
    /** Hand back a protected text to keep in the file, as Windows does. */
    blobs: false,
  };
  const store: KeyStore = {
    name,
    label: "the test store",
    async put(text) {
      state.calls.push("put");
      if (state.failPut) throw new Error("no keyring is running");
      state.held = text;
      return state.blobs ? `blob:${text}` : "";
    },
    async get(kept) {
      state.calls.push("get");
      if (state.failGet) throw new Error("the keyring is locked");
      if (state.blobs) {
        if (!kept.startsWith("blob:")) throw new Error("not a protected text");
        return kept.slice("blob:".length);
      }
      if (state.held === null) throw new Error("no such entry");
      return state.garble ? state.held + "x" : state.held;
    },
    async remove() {
      state.calls.push("remove");
      state.held = null;
    },
  };
  return { store, state };
}

describe("keys in a store", { skip: !posix }, () => {
  it("leave the settings file once the store gave them back", async () => {
    const { store, state } = fakeStore();

    const storage = await saveConfig(settings, store);

    assert.equal(storage.where, "keychain");
    assert.match(storage.note ?? "", /kept in the test store/);
    assert.equal(fileText().includes(KEY), false);
    assert.equal(fileJson().apiToken, "");
    assert.deepEqual(fileJson().apiTokens, {});
    assert.equal(fileJson().keyStore, "keychain");
    assert.deepEqual(state.calls, ["put", "get"]);

    const loaded = await loadConfig(store);
    assert.equal(loaded.apiToken, KEY);
    assert.deepEqual(loaded.apiTokens, { production: KEY });
    assert.equal(loaded.serverUrl, "wss://example.com/tunnel");
  });

  it("stay in the file when the store does not take them", async () => {
    const { store, state } = fakeStore();
    state.failPut = true;

    const storage = await saveConfig(settings, store);

    assert.equal(storage.where, "file");
    assert.match(storage.note ?? "", /stay in the settings file.*no keyring is running/);
    assert.equal(fileJson().apiToken, KEY);
    assert.equal("keyStore" in fileJson(), false);
    assert.equal((await loadConfig(null)).apiToken, KEY);
  });

  it("are not offered again at every save once the store refused them", async () => {
    const { store, state } = fakeStore();
    state.failPut = true;
    await saveConfig(settings, store);
    state.calls.length = 0;

    const storage = await saveConfig({ ...settings, headed: false }, store);

    assert.deepEqual(state.calls, []);
    assert.equal(storage.where, "file");
    assert.equal(storage.note, undefined);
    assert.equal(fileJson().apiToken, KEY);

    // Other keys are a new question, and so is the next start.
    state.failPut = false;
    const other = { ...settings, apiToken: "sjs_other", apiTokens: { production: "sjs_other" } };
    assert.equal((await saveConfig(other, store)).where, "keychain");
  });

  it("stay in the file when the store cannot be read back", async () => {
    const { store, state } = fakeStore();
    state.failGet = true;

    assert.equal((await saveConfig(settings, store)).where, "file");

    assert.equal(fileJson().apiToken, KEY);
    assert.equal("keyStore" in fileJson(), false);
    // Nothing half-stored is left for a later start to trust.
    assert.equal(state.held, null);
  });

  it("stay in the file when the store gives back something else", async () => {
    const { store, state } = fakeStore();
    state.garble = true;

    const storage = await saveConfig(settings, store);

    assert.equal(storage.where, "file");
    assert.match(storage.note ?? "", /something else/);
    assert.equal(fileJson().apiToken, KEY);
    assert.equal(state.held, null);
  });

  it("keep the protected text in the file where the store hands one back", async () => {
    const { store, state } = fakeStore("dpapi");
    state.blobs = true;

    await saveConfig(settings, store);

    assert.equal(fileText().includes(KEY), false);
    assert.equal(fileJson().keyStore, "dpapi");
    assert.match(String(fileJson().protectedKeys), /^blob:/);
    assert.equal((await loadConfig(store)).apiToken, KEY);
  });

  it("are not asked of the store again when only a setting changes", async () => {
    const { store, state } = fakeStore();
    await saveConfig(settings, store);
    state.calls.length = 0;

    const storage = await saveConfig({ ...settings, headed: false }, store);

    assert.deepEqual(state.calls, []);
    assert.equal(storage.where, "keychain");
    assert.equal(storage.note, undefined);
    assert.equal(fileJson().headed, false);
    assert.equal(fileText().includes(KEY), false);
  });

  it("are replaced in the store when a key changes", async () => {
    const { store } = fakeStore();
    await saveConfig(settings, store);

    await saveConfig(
      { ...settings, apiToken: "sjs_other", apiTokens: { production: "sjs_other" } },
      store,
    );

    assert.equal((await loadConfig(store)).apiToken, "sjs_other");
    assert.equal(fileText().includes("sjs_other"), false);
  });

  it("are forgotten by the store when the last key is removed", async () => {
    const { store, state } = fakeStore();
    await saveConfig(settings, store);

    await saveConfig({ ...settings, apiToken: "", apiTokens: {} }, store);

    assert.equal(state.held, null);
    assert.equal("keyStore" in fileJson(), false);
    assert.equal((await loadConfig(store)).apiToken, "");
  });

  it("go back to the file when a later save finds the store broken", async () => {
    const { store, state } = fakeStore();
    await saveConfig(settings, store);
    state.failPut = true;

    const changed = { ...settings, apiToken: "sjs_other", apiTokens: { production: "sjs_other" } };
    assert.equal((await saveConfig(changed, store)).where, "file");

    assert.equal(fileJson().apiToken, "sjs_other");
    assert.equal("keyStore" in fileJson(), false);
    // The old keys are not left in the store for a later start to prefer.
    assert.equal(state.held, null);
  });
});

describe("an install from before the store", { skip: !posix }, () => {
  it("has its keys moved on the first start", async () => {
    writeSettings({ ...settings });
    const { store } = fakeStore();

    const loaded = await loadConfig(store);

    assert.equal(loaded.apiToken, KEY);
    assert.equal(fileText().includes(KEY), false);
    assert.equal(fileJson().keyStore, "keychain");
    assert.equal(keyStorage(store).where, "keychain");
    assert.match(keyStorage(store).note ?? "", /moved from the settings file to the test store/);
    assert.equal(fs.statSync(settingsFile()).mode & 0o777, 0o600);

    await loadConfig(store);
    assert.match(keyStorage(store).note ?? "", /read from the test store/);
  });

  it("keeps its file untouched when the store does not work", async () => {
    writeSettings({ ...settings });
    const before = fileText();
    const { store, state } = fakeStore();
    state.garble = true;

    const loaded = await loadConfig(store);

    assert.equal(loaded.apiToken, KEY);
    assert.equal(fileText(), before);
    assert.equal(keyStorage(store).where, "file");

    // A save of the same keys in the same run does not ask the store again.
    state.calls.length = 0;
    await saveConfig({ ...loaded, headed: false }, store);
    assert.deepEqual(state.calls, []);
    assert.equal(fileJson().apiToken, KEY);
  });

  it("keeps its file untouched without a store", async () => {
    writeSettings({ ...settings });
    const before = fileText();

    assert.equal((await loadConfig(null)).apiToken, KEY);
    assert.equal(fileText(), before);
  });

  it("still moves the single old key into the per-server list", async () => {
    writeSettings({ ...settings, apiTokens: {} });
    const { store } = fakeStore();

    const loaded = await loadConfig(store);

    assert.deepEqual(loaded.apiTokens, { production: KEY });
    assert.deepEqual((await loadConfig(store)).apiTokens, { production: KEY });
  });
});

describe("a store that cannot be read at start", { skip: !posix }, () => {
  it("leaves the app without keys, says so, and loses nothing", async () => {
    const { store, state } = fakeStore();
    await saveConfig(settings, store);
    state.failGet = true;

    const loaded = await loadConfig(store);

    assert.equal(loaded.apiToken, "");
    assert.match(keyStorage(store).problem ?? "", /could not be read from the test store.*locked/);
    assert.equal(state.held !== null, true);
    assert.equal(fileJson().keyStore, "keychain");
  });

  it("is left alone by a save that has no keys to give", async () => {
    const { store, state } = fakeStore("dpapi");
    state.blobs = true;
    await saveConfig(settings, store);
    const protectedKeys = fileJson().protectedKeys;
    state.failGet = true;
    const loaded = await loadConfig(store);
    state.calls.length = 0;

    // The window saves a setting while it has no key to show.
    const storage = await saveConfig({ ...loaded, headed: false }, store);

    assert.deepEqual(state.calls, []);
    assert.match(storage.problem ?? "", /could not be read/);
    assert.equal(fileJson().keyStore, "dpapi");
    assert.equal(fileJson().protectedKeys, protectedKeys);
    assert.equal(fileJson().headed, false);

    // The store works again: the keys are back.
    state.failGet = false;
    assert.equal((await loadConfig(store)).apiToken, KEY);
    assert.equal(keyStorage(store).problem, undefined);
  });

  it("is replaced when a key is pasted again", async () => {
    const { store, state } = fakeStore();
    await saveConfig(settings, store);
    state.failGet = true;
    const loaded = await loadConfig(store);
    state.failGet = false;

    const pasted = { ...loaded, apiToken: "sjs_new", apiTokens: { production: "sjs_new" } };
    const storage = await saveConfig(pasted, store);

    assert.equal(storage.problem, undefined);
    assert.equal((await loadConfig(store)).apiToken, "sjs_new");
  });

  it("is a problem too when the file names a store this system lacks", async () => {
    writeSettings({
      ...settings,
      apiToken: "",
      apiTokens: {},
      keyStore: "dpapi",
      protectedKeys: "AAAA",
    });
    const before = fileText();
    const { store } = fakeStore("keychain");

    assert.equal((await loadConfig(store)).apiToken, "");
    assert.match(keyStorage(store).problem ?? "", /not available here/);
    assert.equal((await loadConfig(null)).apiToken, "");
    assert.equal(fileText(), before);
  });

  it("does not matter when the file still has the keys in plain text", async () => {
    writeSettings({ ...settings, keyStore: "keychain" });
    const { store, state } = fakeStore();
    state.failGet = true;
    state.failPut = true;

    assert.equal((await loadConfig(store)).apiToken, KEY);
    assert.equal(keyStorage(store).problem, undefined);
  });
});

describe("the switch that keeps keys in the file", { skip: !posix }, () => {
  it("keeps them there on a save", async () => {
    process.env.SJS_KEYS_IN_FILE = "1";
    const { store, state } = fakeStore();

    assert.equal((await saveConfig(settings, store)).where, "file");

    assert.equal(fileJson().apiToken, KEY);
    assert.deepEqual(state.calls, []);
  });

  it("brings them back from the store on the next start", async () => {
    const { store, state } = fakeStore();
    await saveConfig(settings, store);
    process.env.SJS_KEYS_IN_FILE = "1";

    const loaded = await loadConfig(store);

    assert.equal(loaded.apiToken, KEY);
    assert.equal(fileJson().apiToken, KEY);
    assert.equal("keyStore" in fileJson(), false);
    assert.equal(state.held, null);
  });
});

describe("a store that takes its time", { skip: !posix }, () => {
  it("does not hold up the file: the keys are on disk before it answers", async () => {
    const { store } = fakeStore();
    let answer!: () => void;
    const asked = new Promise<void>((resolve) => {
      const put = store.put.bind(store);
      store.put = async (text) => {
        resolve();
        await new Promise<void>((release) => (answer = release));
        return put(text);
      };
    });

    const saving = saveConfig(settings, store);
    await asked;

    // The keyring is still showing its dialog. Closing the app now loses nothing.
    assert.equal(fileJson().apiToken, KEY);
    assert.equal("keyStore" in fileJson(), false);

    answer();
    assert.equal((await saving).where, "keychain");
    assert.equal(fileText().includes(KEY), false);
  });
});

describe("saves asked for at once", { skip: !posix }, () => {
  it("run in the order they were asked, each with the settings of its moment", async () => {
    const { store } = fakeStore();
    const live = { ...settings, apiTokens: { ...settings.apiTokens } };

    const first = saveConfig(live, store);
    live.apiToken = "sjs_second";
    live.apiTokens.production = "sjs_second";
    live.headed = false;
    const second = saveConfig(live, store);
    await Promise.all([first, second]);

    assert.equal(fileJson().headed, false);
    assert.equal((await loadConfig(store)).apiToken, "sjs_second");
  });
});
