/**
 * Where the device keys rest: the system's own protected storage instead of
 * plain text in the settings file.
 *
 * | System  | Store                                  | Tool             |
 * | ------- | -------------------------------------- | ---------------- |
 * | macOS   | the login keychain                     | `security`       |
 * | Windows | the user's data protection (DPAPI)     | PowerShell       |
 * | Linux   | the secret service (GNOME Keyring etc.) | `secret-tool`    |
 *
 * What this buys: the keys are encrypted at rest, so a backup, a synced
 * folder or a copied settings file no longer carries them. What it does not:
 * a program running as the same user can still ask the same tool. Tying the
 * keychain entry to this app alone needs a signed app, and an unsigned one
 * would make macOS ask for permission after every update.
 *
 * Nothing here decides to drop the plain copy. `config.ts` does, and only
 * after a key read back from the store is the one it put there.
 */

import { spawn } from "child_process";
import os from "os";

/** The one text a store keeps: the keys as JSON, in base64, so it is one plain word. */
export interface KeyStore {
  /** Written to the settings file, and compared on the next start. */
  readonly name: "keychain" | "dpapi" | "secret-service";
  /** For messages. */
  readonly label: string;
  /** Keep the text. Returns what the settings file has to hold to get it back ("" for most). */
  put(text: string): Promise<string>;
  /** The text again, given what `put` returned. Throws when it is not there. */
  get(kept: string): Promise<string>;
  /** Forget it. */
  remove(): Promise<void>;
}

/** Runs a tool: resolves with its output, rejects on a non-zero exit, an error or the time limit. */
export type RunTool = (
  command: string,
  args: string[],
  options?: { stdin?: string; timeoutMs?: number },
) => Promise<string>;

const SERVICE = "sjs-desktop";
const ACCOUNT = "device-keys";

/** Storing is quick. Reading may wait for someone to unlock a keyring. */
const WRITE_TIMEOUT_MS = 20_000;
const READ_TIMEOUT_MS = 60_000;

/**
 * The text is base64, and it travels on stdin and inside a `security`
 * command line: anything else would be a parsing question on three systems.
 */
function assertPlainWord(text: string): void {
  if (!/^[A-Za-z0-9+/=]+$/.test(text)) {
    throw new Error("the text to store is not base64");
  }
}

export const runTool: RunTool = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      proc.kill();
      finish(() => reject(new Error(`${command} gave no answer in time`)));
    }, options.timeoutMs ?? WRITE_TIMEOUT_MS);
    proc.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", (err) => finish(() => reject(err)));
    proc.on("close", (code) =>
      finish(() => {
        if (code === 0) resolve(stdout);
        // Never the output: for a read it could be the keys.
        else reject(new Error(`${command} exit ${code}: ${stderr.trim().slice(0, 300)}`));
      }),
    );
    // A tool that exits before reading must not take the app down with EPIPE.
    proc.stdin.on("error", () => {});
    proc.stdin.end(options.stdin ?? "");
  });

// ============================================================================
// macOS: the login keychain, through `security`
// ============================================================================

/**
 * The entry is made by `security`, so `security` may read it back without a
 * prompt, now and after an update of this app. The key goes in on stdin
 * (`security -i` reads commands there) so it never shows in a process list.
 */
/** By its full path: the keys go through it, so it is not looked up on PATH. */
const SECURITY = "/usr/bin/security";

export function macKeychain(run: RunTool = runTool, account = ACCOUNT): KeyStore {
  const where = ["-a", account, "-s", SERVICE];
  return {
    name: "keychain",
    label: "the macOS keychain",
    async put(text) {
      assertPlainWord(text);
      await run(SECURITY, ["-i"], {
        stdin: `add-generic-password -U ${where.join(" ")} -w ${text}\n`,
      });
      return "";
    },
    async get() {
      const out = await run(SECURITY, ["find-generic-password", ...where, "-w"], {
        timeoutMs: READ_TIMEOUT_MS,
      });
      return out.trim();
    },
    async remove() {
      await run(SECURITY, ["delete-generic-password", ...where]);
    },
  };
}

// ============================================================================
// Windows: data protection (DPAPI), through PowerShell
// ============================================================================

const POWERSHELL = ["-NoProfile", "-NonInteractive", "-Command"];

/**
 * One line each and no double quote, as a Windows command line needs. The
 * text comes in on stdin and the result goes out on stdout.
 */
export const DPAPI_PROTECT =
  "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
  "$plain = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd().Trim()); " +
  "$blob = [Security.Cryptography.ProtectedData]::Protect($plain, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); " +
  "[Console]::Out.Write([Convert]::ToBase64String($blob))";

export const DPAPI_UNPROTECT =
  "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
  "$blob = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
  "$plain = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); " +
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain))";

/**
 * Windows encrypts the text with a key of the signed-in user and hands the
 * result back; the settings file keeps that, and only this user on this
 * machine can turn it into the keys again.
 */
export function windowsDataProtection(run: RunTool = runTool): KeyStore {
  return {
    name: "dpapi",
    label: "Windows data protection",
    async put(text) {
      assertPlainWord(text);
      const blob = (
        await run("powershell", [...POWERSHELL, DPAPI_PROTECT], { stdin: text })
      ).trim();
      assertPlainWord(blob);
      return blob;
    },
    async get(kept) {
      assertPlainWord(kept);
      const out = await run("powershell", [...POWERSHELL, DPAPI_UNPROTECT], {
        stdin: kept,
        timeoutMs: READ_TIMEOUT_MS,
      });
      return out.trim();
    },
    async remove() {
      // The protected text lives in the settings file; there is nothing else.
    },
  };
}

// ============================================================================
// Linux: the secret service, through `secret-tool`
// ============================================================================

/**
 * `secret-tool` comes with libsecret (the `libsecret-tools` package on
 * Debian and Ubuntu). Where it is missing, or no keyring runs, every call
 * fails and the keys stay in the settings file.
 */
export function linuxSecretService(run: RunTool = runTool, account = ACCOUNT): KeyStore {
  const where = ["service", SERVICE, "account", account];
  return {
    name: "secret-service",
    label: "the system keyring",
    async put(text) {
      assertPlainWord(text);
      await run("secret-tool", ["store", "--label=Smart Job Seeker device keys", ...where], {
        stdin: text,
      });
      return "";
    },
    async get() {
      const out = await run("secret-tool", ["lookup", ...where], { timeoutMs: READ_TIMEOUT_MS });
      return out.trim();
    },
    async remove() {
      await run("secret-tool", ["clear", ...where]);
    },
  };
}

/** The store of the system this runs on. */
export function platformKeyStore(platform: NodeJS.Platform = os.platform()): KeyStore | null {
  if (platform === "darwin") return macKeychain();
  if (platform === "win32") return windowsDataProtection();
  if (platform === "linux") return linuxSecretService();
  return null;
}
