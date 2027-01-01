/**
 * SJS Sidecar — Entry point for Tauri sidecar mode
 *
 * Communicates with the Tauri shell via stdin/stdout JSON messages.
 * Each line on stdout is a JSON object with a `type` field.
 * Each line on stdin is a JSON command from the Tauri shell.
 */

import { keyStorage, loadConfig, saveConfig, type AppConfig, type KeyStorage } from "./config";
import {
  APP_VERSION,
  connect,
  disconnect,
  getStatus,
  isBrowserRunning,
  setSystemInput,
} from "./tunnel-client";
import {
  ensureChromeForTesting,
  getInstalledChromePath,
  getInstalledVersion,
  updateChromeForTesting,
} from "./chrome-for-testing";
import { launchChrome, type ChromeSession } from "./chrome-manager";
import { lastProfileKey } from "./chrome-profile-dir";
import { isChromeBlocked, prepareAllowCommand } from "./chrome-sandbox";
import { signIn, SignInCancelled } from "./sign-in";
import os from "os";
import readline from "readline";

// ============================================================================
// Sidecar → Tauri (stdout JSON lines)
// ============================================================================

function emit(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function emitStatus(status: string): void {
  emit({ type: "status", status });
}

function emitLog(message: string): void {
  emit({ type: "log", message });
}

function emitError(message: string): void {
  emit({ type: "error", message });
}

// ============================================================================
// Tauri → Sidecar (stdin JSON commands)
// ============================================================================

interface ConfigureCommand {
  type: "configure";
  server?: string;
  serverUrl: string;
  apiToken: string;
  apiTokens?: Record<string, string>;
  autoConnect?: boolean;
  headed?: boolean;
  autoReconnect?: boolean;
  systemInput?: boolean;
}

interface StartCommand {
  type: "start";
}

interface StopCommand {
  type: "stop";
}

interface GetStatusCommand {
  type: "getStatus";
}

interface GetConfigCommand {
  type: "getConfig";
}

interface EnsureChromeCommand {
  type: "ensureChrome";
}

interface CheckChromeCommand {
  type: "checkChrome";
}

interface OpenChromeCommand {
  type: "openChrome";
}

interface CloseChromeCommand {
  type: "closeChrome";
}

interface SignInCommand {
  type: "signIn";
  /** The server's id in the picker, handed back with the key. */
  server: string;
  serverUrl: string;
}

interface CancelSignInCommand {
  type: "cancelSignIn";
}

type SidecarCommand =
  | ConfigureCommand
  | StartCommand
  | StopCommand
  | GetStatusCommand
  | GetConfigCommand
  | EnsureChromeCommand
  | CheckChromeCommand
  | OpenChromeCommand
  | CloseChromeCommand
  | SignInCommand
  | CancelSignInCommand;

// ============================================================================
// Command handlers
// ============================================================================

let config: AppConfig;
let debugChrome: ChromeSession | null = null;

function handleConfigure(cmd: ConfigureCommand): void {
  if (cmd.server !== undefined) {
    config.server = cmd.server;
  }
  // Trimmed where they are stored: a key pasted with a space or a line break
  // around it is otherwise refused as a wrong key.
  config.serverUrl = cmd.serverUrl.trim();
  config.apiToken = cmd.apiToken.trim();
  if (cmd.apiTokens !== undefined) {
    config.apiTokens = Object.fromEntries(
      Object.entries(cmd.apiTokens).map(([server, token]) => [server, token.trim()]),
    );
  }
  if (cmd.autoConnect !== undefined) {
    config.autoConnect = cmd.autoConnect;
  }
  if (cmd.headed !== undefined) {
    config.headed = cmd.headed;
  }
  if (cmd.autoReconnect !== undefined) {
    config.autoReconnect = cmd.autoReconnect;
  }
  if (cmd.systemInput !== undefined) {
    config.systemInput = cmd.systemInput;
    // Counts from the next action, without reconnecting.
    setSystemInput(config.systemInput);
  }
  void saveConfig(config).then(reportKeyStorage);
  emitLog(
    `Configuration saved (autoConnect=${config.autoConnect}, headed=${config.headed}, autoReconnect=${config.autoReconnect}, systemInput=${config.systemInput}, server=${config.server}, serverUrl=${config.serverUrl ? "set" : "empty"}, apiToken=${config.apiToken ? "set" : "empty"})`,
  );
  emit({ type: "configured", config: { serverUrl: config.serverUrl, headed: config.headed } });
}

/** Say where the device keys rest when that changed, and when they cannot be read. */
function reportKeyStorage(storage: KeyStorage): void {
  if (storage.note) emitLog(storage.note);
  if (storage.problem) emitError(storage.problem);
}

/**
 * Keys in a store that could not be read when the app started (a keyring
 * that was still locked) get one more try when someone asks to connect.
 */
async function retryUnreadKeys(): Promise<void> {
  if (config.apiToken || !keyStorage().problem) return;
  config = await loadConfig();
  if (config.apiToken) {
    emitLog("Device keys read after all");
    handleGetConfig();
  }
}

async function handleOpenChrome(): Promise<void> {
  const tunnelStatus = getStatus();
  if (tunnelStatus !== "disconnected") {
    emitError("Cannot open the browser while the device is connected. Disconnect first.");
    return;
  }
  if (debugChrome) {
    emitError("Debug browser is already open");
    return;
  }

  try {
    emitLog("Opening debug browser...");
    // The profile imports run in, so a sign-in made here is one they find.
    // Before any import has run there is none yet; the first import then
    // takes this one over (chrome-profile-dir.ts).
    debugChrome = await launchChrome({ headed: true, profileKey: lastProfileKey() });
    emit({ type: "chromeDebug", open: true });
    emitLog("Debug browser opened");

    // Auto-clear when the user closes Chrome manually
    debugChrome.process.on("exit", () => {
      debugChrome = null;
      emit({ type: "chromeDebug", open: false });
      emitLog("Debug browser closed");
    });
  } catch (err) {
    debugChrome = null;
    emitError(`Failed to open debug browser: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleCloseChrome(): Promise<void> {
  if (!debugChrome) return;
  try {
    await debugChrome.kill();
  } catch {
    /* already dead */
  }
  debugChrome = null;
  emit({ type: "chromeDebug", open: false });
  emitLog("Debug browser closed");
}

async function handleStart(): Promise<void> {
  await retryUnreadKeys();
  if (!config.serverUrl || !config.apiToken) {
    emitError(keyStorage().problem ?? "Server URL and API token required. Send 'configure' first.");
    return;
  }

  // Close debug browser before connecting — can't share the profile
  if (debugChrome) {
    handleCloseChrome();
  }

  emitLog(`Connecting to ${config.serverUrl}...`);
  connect(config, {
    onStatusChange: (status) => {
      emitStatus(status);
    },
    onError: (error) => {
      emitError(error);
    },
    onLog: (message) => {
      emitLog(message);
    },
  });
  // Always report current status so the UI stays in sync
  emitStatus(getStatus());
}

function handleStop(): void {
  disconnect();
  emitStatus("disconnected");
  emitLog("Disconnected");
}

function handleGetStatus(): void {
  const status = getStatus();
  emitStatus(status);
}

function handleGetConfig(): void {
  emit({
    type: "config",
    server: config.server || "",
    serverUrl: config.serverUrl,
    apiToken: config.apiToken || "",
    apiTokens: config.apiTokens || {},
    autoConnect: config.autoConnect,
    headed: config.headed,
    autoReconnect: config.autoReconnect,
    systemInput: config.systemInput,
    // The settings show the system-input switch on macOS and Windows only.
    platform: process.platform,
    chromeVersion: getInstalledVersion(),
  });
}

async function handleEnsureChrome(): Promise<void> {
  try {
    emitLog("Checking Chrome for Testing...");
    let reported = "";
    const chromePath = await ensureChromeForTesting((percent, status) => {
      // Once per step, not for every piece that arrives.
      if (status === reported) return;
      reported = status;
      emit({ type: "chromeDownloadProgress", percent, status });
    });
    emit({ type: "chromeReady", path: chromePath, version: getInstalledVersion() });
    emitLog(`Chrome for Testing ready: ${chromePath}`);
    await handleCheckChrome();
    void checkForChromeUpdate();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ type: "chromeFailed", message });
    emitLog(`Chrome for Testing failed: ${message}`);
  }
}

/**
 * Whether the system lets the browser start, and if not, the command that makes
 * it (chrome-sandbox.ts). Before this only an import would have found out.
 */
async function handleCheckChrome(): Promise<void> {
  const chromePath = getInstalledChromePath();
  if (!chromePath) return;
  try {
    if (await isChromeBlocked(chromePath)) {
      emit({ type: "chromeBlocked", command: prepareAllowCommand() });
      emitLog("This system blocks the app's Chrome. The Connection tab shows how to allow it.");
    } else {
      emit({ type: "chromeAllowed" });
    }
  } catch (err) {
    emit({ type: "chromeAllowed" });
    emitLog(`Could not check Chrome: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** How often a running app asks; the check itself looks for a version once a day. */
const CHROME_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Keep the browser current. Asked when the app starts and every few hours
 * after, since the app sits in the tray for weeks. The download happens in
 * the background; the new version goes in only while no browser is open.
 */
async function checkForChromeUpdate(): Promise<void> {
  const result = await updateChromeForTesting({
    canReplace: () => !debugChrome && !isBrowserRunning(),
    log: emitLog,
  });
  if (result === "updated") {
    emit({ type: "chromeReady", path: getInstalledChromePath(), version: getInstalledVersion() });
  }
}

/** The sign-in being waited for. A new one replaces it. */
let signingIn: AbortController | null = null;

/**
 * Get a device key by asking the person in their own browser (sign-in.ts).
 * The window opens the page and saves the key: it owns the settings.
 */
async function handleSignIn(cmd: SignInCommand): Promise<void> {
  signingIn?.abort();
  const current = new AbortController();
  signingIn = current;
  const report = (msg: Record<string, unknown>) => {
    // One that was replaced has nothing more to say.
    if (signingIn === current) emit({ type: "signIn", ...msg });
  };

  try {
    const { deviceKey, name } = await signIn({
      serverUrl: cmd.serverUrl,
      deviceName: os.hostname().replace(/\.(local|lan|home)$/i, ""),
      signal: current.signal,
      onOpen: (url) => report({ state: "waiting", url }),
    });
    report({ state: "done", server: cmd.server, deviceKey });
    emitLog(`Signed in${name ? ` as "${name}"` : ""}`);
  } catch (err) {
    if (err instanceof SignInCancelled) {
      report({ state: "cancelled" });
    } else {
      report({ state: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (signingIn === current) signingIn = null;
  }
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  config = await loadConfig();

  emitLog(`SJS Sidecar v${APP_VERSION} started`);
  emitStatus("disconnected");
  reportKeyStorage(keyStorage());

  // Report config state
  handleGetConfig();

  // The browser imports run in: downloaded at the first start, and kept
  // current after that, now and every few hours.
  if (getInstalledChromePath()) void handleCheckChrome().then(checkForChromeUpdate);
  else void handleEnsureChrome();
  setInterval(() => void checkForChromeUpdate(), CHROME_UPDATE_INTERVAL_MS).unref();

  // Auto-connect if configured
  if (config.autoConnect && config.serverUrl && config.apiToken) {
    emitLog("Auto-connecting...");
    await handleStart();
  }

  // Listen for commands on stdin
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  });

  rl.on("line", async (line) => {
    let cmd: SidecarCommand;
    try {
      cmd = JSON.parse(line.trim());
    } catch {
      emitError(`Invalid command: ${line}`);
      return;
    }

    switch (cmd.type) {
      case "configure":
        handleConfigure(cmd);
        break;
      case "start":
        await handleStart();
        break;
      case "stop":
        handleStop();
        break;
      case "getStatus":
        handleGetStatus();
        break;
      case "getConfig":
        handleGetConfig();
        break;
      case "ensureChrome":
        await handleEnsureChrome();
        break;
      case "checkChrome":
        await handleCheckChrome();
        break;
      case "openChrome":
        await handleOpenChrome();
        break;
      case "closeChrome":
        await handleCloseChrome();
        break;
      case "signIn":
        await handleSignIn(cmd);
        break;
      case "cancelSignIn":
        signingIn?.abort();
        break;
      default:
        emitError(`Unknown command type: ${(cmd as { type: string }).type}`);
    }
  });

  rl.on("close", () => {
    // stdin closed — Tauri shell is shutting down
    disconnect();
    if (debugChrome) debugChrome.kill();
    process.exit(0);
  });

  // Handle graceful shutdown
  process.on("SIGINT", () => {
    disconnect();
    if (debugChrome) debugChrome.kill();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    disconnect();
    if (debugChrome) debugChrome.kill();
    process.exit(0);
  });
}

main().catch((err) => {
  emitError(`Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
