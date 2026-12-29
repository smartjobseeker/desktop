/**
 * App configuration persistence.
 *
 * Settings live in a JSON file in the user's app data directory. The device
 * keys rest in the system's protected storage (`key-store.ts`) wherever that
 * works, and in the settings file where it does not.
 *
 * The rule that keeps a key from being lost: the plain copy leaves the file
 * only after the keys were put in the store AND read back from it, the same.
 * Any doubt (no store, a tool missing, a different answer) keeps them in the
 * file, which only its owner can read.
 */

import fs from "fs";
import path from "path";
import os from "os";
import { platformKeyStore, type KeyStore } from "./key-store";

export interface AppConfig {
  /** Server preset (production, preview, dev, custom) */
  server: string;
  /** Server tunnel WebSocket URL (e.g., wss://www.smartjobseeker.com/tunnel) */
  serverUrl: string;
  /** API token for the active server (kept for backward compat) */
  apiToken: string;
  /** Per-server API tokens keyed by server id */
  apiTokens: Record<string, string>;
  /** Optional custom Chrome path */
  chromePath?: string;
  /** Whether to auto-connect on startup */
  autoConnect: boolean;
  /** Show Chrome window (headed mode) */
  headed: boolean;
  /** Auto-reconnect on unexpected disconnect */
  autoReconnect: boolean;
  /**
   * Type and click through the system on macOS and Windows, where it is off
   * until the device's owner turns it on (tunnel/input-gate.ts). Linux
   * ignores it.
   */
  systemInput: boolean;
}

/** Where the device keys rest after a load or a save. */
export interface KeyStorage {
  /** "file", or the name of the store that holds them. */
  where: "file" | KeyStore["name"];
  /** Set when something about the keys needs saying. */
  note?: string;
  /** Set when keys are in a store and could not be read: the app has none until that is solved. */
  problem?: string;
}

const DEFAULT_CONFIG: AppConfig = {
  // Empty, so the UI picks its own default (production) for a fresh install.
  // It was "dev", which sent a stranger's first connect to the dev box.
  server: "",
  serverUrl: "",
  apiToken: "",
  apiTokens: {},
  autoConnect: false,
  headed: true,
  autoReconnect: true,
  systemInput: false,
};

/** What the file holds besides the settings when the keys are in a store. */
interface StoredElsewhere {
  /** The store's name. */
  keyStore?: string;
  /** What that store needs to give the keys back (Windows: the protected text itself). */
  protectedKeys?: string;
}

type Keys = Pick<AppConfig, "apiToken" | "apiTokens">;

interface KeyState {
  /** The store the keys are in, checked by reading them back, and the text that went in. */
  held: { store: KeyStore["name"]; kept: string; text: string } | null;
  /** A store the file points at that could not be read. Left alone until new keys come. */
  unread: { store: string; kept: string; reason: string } | null;
  /** What the last load did with the keys, for the log. */
  loadNote?: string;
  /** The keys a store last failed to take, so the same ones are not offered at every save. */
  refused?: string;
}

/** Per settings file, so tests with a home of their own start clean. */
const states = new Map<string, KeyState>();

function stateFor(configPath: string): KeyState {
  let state = states.get(configPath);
  if (!state) {
    state = { held: null, unread: null };
    states.set(configPath, state);
  }
  return state;
}

let queue: Promise<unknown> = Promise.resolve();

/** Loads and saves run one after another: each asks a store and then writes the file. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work);
  queue = run.catch(() => undefined);
  return run;
}

function getConfigPath(): string {
  const appName = "sjs-desktop";
  const platform = os.platform();

  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", appName, "config.json");
  } else if (platform === "win32") {
    return path.join(process.env["APPDATA"] || os.homedir(), appName, "config.json");
  } else {
    return path.join(os.homedir(), ".config", appName, "config.json");
  }
}

/** `SJS_KEYS_IN_FILE=1` keeps the keys in the settings file, as before. */
function fileOnly(): boolean {
  return process.env["SJS_KEYS_IN_FILE"] === "1";
}

function hasKeys(keys: Keys): boolean {
  return !!keys.apiToken || Object.values(keys.apiTokens ?? {}).some(Boolean);
}

function encodeKeys(keys: Keys): string {
  const plain = JSON.stringify({ apiToken: keys.apiToken, apiTokens: keys.apiTokens });
  return Buffer.from(plain, "utf-8").toString("base64");
}

function decodeKeys(text: string): Keys {
  const parsed: unknown = JSON.parse(Buffer.from(text, "base64").toString("utf-8"));
  const { apiToken, apiTokens } = (parsed ?? {}) as Partial<Keys>;
  if (typeof apiToken !== "string" || typeof apiTokens !== "object" || apiTokens === null) {
    throw new Error("what it holds is not a set of device keys");
  }
  return { apiToken, apiTokens: { ...apiTokens } };
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Put the keys in the store and read them back. Only the same text back
 * counts; anything else throws and the caller keeps the plain copy.
 */
async function putAndCheck(store: KeyStore, text: string): Promise<KeyState["held"]> {
  const kept = await store.put(text);
  const back = await store.get(kept);
  if (back !== text) throw new Error("it gave back something else than was put in");
  return { store: store.name, kept, text };
}

function writeFile(configPath: string, config: AppConfig, state: KeyState): void {
  const contents: AppConfig & StoredElsewhere = { ...config };
  if (state.held) {
    contents.apiToken = "";
    contents.apiTokens = {};
    contents.keyStore = state.held.store;
    if (state.held.kept) contents.protectedKeys = state.held.kept;
  } else if (state.unread) {
    contents.keyStore = state.unread.store;
    if (state.unread.kept) contents.protectedKeys = state.unread.kept;
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  // Only the owner may read the file: it holds the device keys wherever no
  // store took them. The mode on the write covers a new file, the chmod one
  // that was made world-readable by an earlier version. On Windows both do
  // nothing; the folder there is the user's own.
  fs.writeFileSync(configPath, JSON.stringify(contents, null, 2), { mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
}

function storageOf(state: KeyState, store: KeyStore | null, note?: string): KeyStorage {
  const storage: KeyStorage = { where: state.held ? state.held.store : "file" };
  if (note) storage.note = note;
  if (state.unread) {
    const label = store && store.name === state.unread.store ? store.label : state.unread.store;
    storage.problem =
      `The device keys could not be read from ${label} (${state.unread.reason}). ` +
      "Sign in again, or paste a device key from Job Import > My Devices.";
  }
  return storage;
}

/** Where the keys are now, for the settings file of this user, and what the last load did. */
export function keyStorage(store: KeyStore | null = platformKeyStore()): KeyStorage {
  const state = stateFor(getConfigPath());
  return storageOf(state, store, state.loadNote);
}

/**
 * Read the settings, and the keys from wherever they rest.
 *
 * `store` is the system's own by default. Tests pass one of their own, or
 * `null`, so they never touch the real keychain of whoever runs them.
 */
export function loadConfig(store: KeyStore | null = platformKeyStore()): Promise<AppConfig> {
  return inTurn(() => load(store));
}

async function load(store: KeyStore | null): Promise<AppConfig> {
  const configPath = getConfigPath();
  const state = stateFor(configPath);
  state.held = null;
  state.unread = null;
  state.loadNote = undefined;
  state.refused = undefined;

  let raw: Partial<AppConfig> & StoredElsewhere;
  try {
    if (!fs.existsSync(configPath)) return { ...DEFAULT_CONFIG };
    raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch (err) {
    console.warn(`[Config] Failed to load config: ${err}`);
    return { ...DEFAULT_CONFIG };
  }

  const { keyStore, protectedKeys, ...settings } = raw;
  const config: AppConfig = { ...DEFAULT_CONFIG, ...settings };
  config.apiTokens = { ...config.apiTokens };

  // Plain keys in the file win: they are what an older version, or a save
  // that the store refused, left there.
  if (keyStore && !hasKeys(config)) {
    const kept = protectedKeys ?? "";
    try {
      if (!store || store.name !== keyStore) {
        throw new Error(`they were stored with "${keyStore}", which is not available here`);
      }
      const text = await store.get(kept);
      Object.assign(config, decodeKeys(text));
      state.held = { store: store.name, kept, text };
      state.loadNote = `Device keys read from ${store.label}.`;
    } catch (err) {
      state.unread = { store: keyStore, kept, reason: reasonOf(err) };
    }
  }

  // Migrate: old "preview" server id → "dev" (URL mapping was corrected)
  if (
    config.server === "preview" &&
    (!config.serverUrl || config.serverUrl.includes("dev.smartjobseeker.com"))
  ) {
    config.server = "dev";
    if (config.apiTokens["preview"]) {
      config.apiTokens["dev"] = config.apiTokens["preview"];
      delete config.apiTokens["preview"];
    }
  }
  // Migrate: old config had a single apiToken, copy it into apiTokens
  if (config.apiToken && config.server && !config.apiTokens[config.server]) {
    config.apiTokens[config.server] = config.apiToken;
  }

  // An install from before the store, or one where it failed last time: try
  // to move the plain keys now. The file is rewritten only when that worked.
  if (store && !fileOnly() && !state.held && !state.unread && hasKeys(config)) {
    const text = encodeKeys(config);
    try {
      state.held = await putAndCheck(store, text);
      writeFile(configPath, config, state);
      state.loadNote = `Device keys moved from the settings file to ${store.label}.`;
    } catch {
      state.held = null;
      state.refused = text;
    }
  }

  // The switch that keeps the keys in the file also brings them back to it.
  if (fileOnly() && state.held) {
    const held = state.held;
    state.held = null;
    try {
      writeFile(configPath, config, state);
      await store?.remove().catch(() => undefined);
      state.loadNote = "Device keys are back in the settings file (SJS_KEYS_IN_FILE is set).";
    } catch {
      state.held = held;
    }
  }

  return config;
}

/**
 * Write the settings, and the keys to wherever they can rest. Each save
 * writes the settings as they were when it was asked for.
 */
export function saveConfig(
  config: AppConfig,
  store: KeyStore | null = platformKeyStore(),
): Promise<KeyStorage> {
  const snapshot: AppConfig = { ...config, apiTokens: { ...config.apiTokens } };
  return inTurn(() => save(snapshot, store));
}

async function save(config: AppConfig, store: KeyStore | null): Promise<KeyStorage> {
  const configPath = getConfigPath();
  const state = stateFor(configPath);
  state.loadNote = undefined;
  let note: string | undefined;

  if (!hasKeys(config)) {
    // No keys to keep. A store that could not be read is left as it is: its
    // keys may be readable next time, and this save knows nothing of them.
    if (state.held) {
      await store?.remove().catch(() => undefined);
      state.held = null;
    }
  } else if (store && !fileOnly()) {
    const text = encodeKeys(config);
    const held = state.held?.store === store.name && state.held.text === text;
    // Keys the store refused once since the app started stay in the file
    // without asking again at every save. The next start asks once more.
    const refused = !state.held && state.refused === text;
    if (!held && !refused) {
      const before = state.held;
      // On disk first, in plain text as it always was: a store can take its
      // time (a keyring that asks for a password), and the app may be closed
      // meanwhile. The plain copy goes once the store has proved itself.
      state.held = null;
      state.unread = null;
      tryWriteFile(configPath, config, state);
      try {
        state.held = await putAndCheck(store, text);
        if (!before) note = `Device keys are kept in ${store.label}, not in the settings file.`;
      } catch (err) {
        state.held = null;
        state.refused = text;
        // Nothing half-stored is left behind for a later start to find.
        await store.remove().catch(() => undefined);
        note = `Device keys stay in the settings file: ${store.label} did not take them (${reasonOf(err)}).`;
      }
      state.unread = null;
    }
  } else {
    // No store, or the switch that keeps the keys in the file: what a store
    // still holds is dropped, the file has them from here on.
    if (state.held || state.unread) await store?.remove().catch(() => undefined);
    state.held = null;
    state.unread = null;
  }

  tryWriteFile(configPath, config, state);
  return storageOf(state, store, note);
}

function tryWriteFile(configPath: string, config: AppConfig, state: KeyState): void {
  try {
    writeFile(configPath, config, state);
  } catch (err) {
    console.error(`[Config] Failed to save: ${err}`);
  }
}
