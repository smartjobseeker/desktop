/**
 * Chrome for Testing — Download & Version Management
 *
 * Downloads and manages a bundled Chrome for Testing binary so users
 * don't need Chrome installed. The binary is identical to regular Chrome
 * (same user agent, codecs and TLS stack) but doesn't update itself, so this
 * module does it: `updateChromeForTesting` looks for a newer stable version
 * once a day and swaps it in while no browser is running. Until that existed
 * a device kept the version of the day it was installed, for good, and
 * visited sites with the user's sign-ins in a browser months behind on fixes.
 */

import fs from "fs";
import path from "path";
import os from "os";
import https from "https";
import type { IncomingMessage } from "http";
import { execFile } from "child_process";
import { pipeline } from "stream/promises";
import { unzipCommand } from "./unzip-command";

const VERSION_API =
  "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";

interface CfTMetadata {
  version: string;
  platform: string;
  downloadedAt: string;
  chromePath: string;
  /** When a newer version was last looked for. Absent on installs from before the update check. */
  checkedAt?: string;
}

/** How often a newer version is looked for. */
const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Get the platform key for Chrome for Testing downloads.
 */
function getPlatform(): string {
  const arch = os.arch();
  const platform = os.platform();

  if (platform === "darwin") {
    return arch === "arm64" ? "mac-arm64" : "mac-x64";
  } else if (platform === "win32") {
    return arch === "x64" ? "win64" : "win32";
  } else {
    return "linux64";
  }
}

/**
 * Get the install directory for Chrome for Testing.
 */
export function getCfTInstallDir(): string {
  const appName = "sjs-desktop";
  const platform = os.platform();

  let baseDir: string;
  if (platform === "darwin") {
    baseDir = path.join(os.homedir(), "Library", "Application Support", appName);
  } else if (platform === "win32") {
    baseDir = path.join(process.env["LOCALAPPDATA"] || os.homedir(), appName);
  } else {
    baseDir = path.join(os.homedir(), ".local", "share", appName);
  }

  return path.join(baseDir, "chrome-for-testing");
}

/**
 * Get the Chrome binary path within the CfT install directory.
 */
function getChromeBinaryPath(installDir: string): string {
  const platform = os.platform();

  // Chrome for Testing extracts to a chrome-<platform>/ subdirectory
  const platformDir = getPlatform();
  const chromeDir = path.join(installDir, `chrome-${platformDir}`);

  if (platform === "darwin") {
    return path.join(
      chromeDir,
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
  } else if (platform === "win32") {
    return path.join(chromeDir, "chrome.exe");
  } else {
    return path.join(chromeDir, "chrome");
  }
}

/**
 * Read the metadata file for the installed CfT version.
 */
function readMetadata(installDir: string): CfTMetadata | null {
  const metaPath = path.join(installDir, "metadata.json");
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Write the metadata file.
 */
function writeMetadata(installDir: string, meta: CfTMetadata): void {
  fs.writeFileSync(path.join(installDir, "metadata.json"), JSON.stringify(meta, null, 2));
}

/** Whether dotted version `candidate` is higher than `installed`, part by part as numbers. */
export function isNewerVersion(candidate: string, installed: string): boolean {
  const a = candidate.split(".").map((part) => parseInt(part, 10) || 0);
  const b = installed.split(".").map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

/**
 * Check if Chrome for Testing is installed and return its path.
 */
export function getInstalledChromePath(): string | null {
  const installDir = getCfTInstallDir();
  const meta = readMetadata(installDir);
  if (!meta) return null;

  const chromePath = getChromeBinaryPath(installDir);
  if (fs.existsSync(chromePath)) {
    return chromePath;
  }

  return null;
}

/**
 * Get the installed CfT version, or null if not installed.
 */
export function getInstalledVersion(): string | null {
  const meta = readMetadata(getCfTInstallDir());
  return meta?.version || null;
}

/**
 * Fetch the latest stable Chrome for Testing version info.
 */
export async function fetchLatestVersion(): Promise<{
  version: string;
  downloadUrl: string;
}> {
  return new Promise((resolve, reject) => {
    https
      .get(VERSION_API, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            const stable = json.channels.Stable;
            const platform = getPlatform();
            const download = stable.downloads.chrome.find(
              (d: { platform: string; url: string }) => d.platform === platform,
            );
            if (!download) {
              reject(new Error(`No Chrome for Testing download for ${platform}`));
              return;
            }
            resolve({
              version: stable.version,
              downloadUrl: download.url,
            });
          } catch (err) {
            reject(new Error(`Failed to parse CfT version API: ${err}`));
          }
        });
      })
      .on("error", reject);
  });
}

/**
 * Download and extract Chrome for Testing.
 * Calls onProgress with percentage (0-100) during download.
 */
export async function downloadChromeForTesting(
  onProgress?: (percent: number, status: string) => void,
): Promise<string> {
  const { version, downloadUrl } = await fetchLatestVersion();
  const installDir = getCfTInstallDir();

  onProgress?.(0, `Downloading Chrome for Testing ${version}...`);

  // Create install directory
  fs.mkdirSync(installDir, { recursive: true });

  // Download the ZIP
  const zipPath = path.join(installDir, "chrome.zip");
  await downloadFile(downloadUrl, zipPath, (percent) => {
    onProgress?.(Math.round(percent * 0.8), `Downloading... ${Math.round(percent)}%`);
  });

  // Extract
  onProgress?.(80, "Extracting...");
  await extractZip(zipPath, installDir);

  // Clean up ZIP
  try {
    fs.unlinkSync(zipPath);
  } catch {
    /* ignore */
  }

  // Make binary executable (Linux/macOS)
  const chromePath = getChromeBinaryPath(installDir);
  if (os.platform() !== "win32" && fs.existsSync(chromePath)) {
    fs.chmodSync(chromePath, 0o755);
  }

  // Write metadata
  writeMetadata(installDir, {
    version,
    platform: getPlatform(),
    downloadedAt: new Date().toISOString(),
    chromePath,
  });

  onProgress?.(100, `Chrome for Testing ${version} ready`);
  return chromePath;
}

let installInFlight: Promise<string> | null = null;

/** Whether the first copy of the browser is being downloaded right now. */
export function isInstallingChrome(): boolean {
  return installInFlight !== null;
}

/**
 * Ensure Chrome for Testing is available. Downloads if needed.
 * Returns the path to the Chrome binary.
 *
 * One download at a time: the app starts one by itself and the button in the
 * window can ask for another, into the same file. The second waits for the first.
 */
export async function ensureChromeForTesting(
  onProgress?: (percent: number, status: string) => void,
  install: typeof downloadChromeForTesting = downloadChromeForTesting,
): Promise<string> {
  const existing = getInstalledChromePath();
  if (existing) {
    const version = getInstalledVersion();
    onProgress?.(100, `Chrome for Testing ${version} ready`);
    return existing;
  }

  installInFlight ??= install(onProgress).finally(() => {
    installInFlight = null;
  });
  return installInFlight;
}

// ============================================================================
// Updates
// ============================================================================

export type ChromeUpdateResult =
  /** Nothing is installed; `ensureChromeForTesting` installs. */
  | "not-installed"
  /** Nothing newer, or it is not time to look again, or looking failed. */
  | "current"
  /** A newer version is in place. */
  | "updated"
  /** A newer version is downloaded and waits for the running browser to close. */
  | "staged";

export interface ChromeUpdateOptions {
  /**
   * False while a browser started from this copy is running. Its files cannot
   * be replaced under it: Windows refuses, and elsewhere the next process the
   * running browser starts would be missing its program.
   */
  canReplace: () => boolean;
  log?: (message: string) => void;
  /** For tests: the install directory, the two network calls and the clock. */
  installDir?: string;
  fetchLatest?: () => Promise<{ version: string; downloadUrl: string }>;
  download?: (url: string, destPath: string) => Promise<void>;
  now?: () => number;
}

let updateInFlight: Promise<ChromeUpdateResult> | null = null;

/**
 * Move the installed browser to the latest stable version when there is one.
 *
 * Looks at most once a day. The new version is downloaded and unpacked next
 * to the installed one (`incoming/`) and takes its place by two renames, and
 * only while `canReplace()` says no browser is running; otherwise it stays
 * staged and the next call finishes the job without downloading again.
 *
 * Never throws and never leaves the device without a browser: whatever fails
 * (no network, a broken download, a directory in use), the installed version
 * stays where it is and the next call tries again.
 */
export function updateChromeForTesting(options: ChromeUpdateOptions): Promise<ChromeUpdateResult> {
  // One at a time: the timer and an app start can ask at the same moment.
  updateInFlight ??= runUpdate(options).finally(() => {
    updateInFlight = null;
  });
  return updateInFlight;
}

async function runUpdate(options: ChromeUpdateOptions): Promise<ChromeUpdateResult> {
  const installDir = options.installDir ?? getCfTInstallDir();
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const incoming = path.join(installDir, "incoming");
  const stagedFile = path.join(incoming, "staged.json");

  try {
    const meta = readMetadata(installDir);
    if (!meta || !fs.existsSync(getChromeBinaryPath(installDir))) return "not-installed";

    // A version downloaded earlier that could not be put in place then.
    let staged: string | null = null;
    try {
      staged = (JSON.parse(fs.readFileSync(stagedFile, "utf-8")) as { version: string }).version;
    } catch {
      /* nothing staged */
    }
    if (staged && !isNewerVersion(staged, meta.version)) {
      fs.rmSync(incoming, { recursive: true, force: true });
      staged = null;
    }

    if (!staged) {
      const lastChecked = meta.checkedAt ? Date.parse(meta.checkedAt) : 0;
      if (now() - lastChecked < UPDATE_CHECK_EVERY_MS) return "current";

      const latest = await (options.fetchLatest ?? fetchLatestVersion)();
      writeMetadata(installDir, { ...meta, checkedAt: new Date(now()).toISOString() });
      if (!isNewerVersion(latest.version, meta.version)) return "current";

      log(`Browser update: downloading ${latest.version} (installed: ${meta.version})`);
      fs.rmSync(incoming, { recursive: true, force: true });
      fs.mkdirSync(incoming, { recursive: true });
      const zipPath = path.join(incoming, "chrome.zip");
      await (options.download ?? downloadFile)(latest.downloadUrl, zipPath);
      await extractZip(zipPath, incoming);
      fs.rmSync(zipPath, { force: true });
      const stagedBinary = getChromeBinaryPath(incoming);
      if (!fs.existsSync(stagedBinary)) {
        throw new Error(`the download holds no browser at ${stagedBinary}`);
      }
      if (os.platform() !== "win32") fs.chmodSync(stagedBinary, 0o755);
      fs.writeFileSync(stagedFile, JSON.stringify({ version: latest.version }));
      staged = latest.version;
    }

    if (!options.canReplace()) {
      log(`Browser update: ${staged} is ready and goes in once the browser is closed`);
      return "staged";
    }

    // Two renames, so the browser is whole before and after. Nothing between
    // them awaits, so no import can start a browser halfway.
    const platformDir = `chrome-${getPlatform()}`;
    const current = path.join(installDir, platformDir);
    const previous = path.join(installDir, "previous");
    fs.rmSync(previous, { recursive: true, force: true });
    fs.renameSync(current, previous);
    try {
      fs.renameSync(path.join(incoming, platformDir), current);
    } catch (err) {
      fs.renameSync(previous, current);
      throw err;
    }
    writeMetadata(installDir, {
      version: staged,
      platform: getPlatform(),
      downloadedAt: new Date(now()).toISOString(),
      checkedAt: new Date(now()).toISOString(),
      chromePath: getChromeBinaryPath(installDir),
    });
    fs.rmSync(previous, { recursive: true, force: true });
    fs.rmSync(incoming, { recursive: true, force: true });
    log(`Browser update: now on ${staged}`);
    return "updated";
  } catch (err) {
    log(
      `Browser update: kept the installed version (${err instanceof Error ? err.message : String(err)})`,
    );
    return "current";
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** A connection on which nothing arrives for this long is given up. */
const DOWNLOAD_IDLE_MS = 60_000;

/** `options` is for tests: the request function and the wait on a silent connection. */
export async function downloadFile(
  url: string,
  destPath: string,
  onProgress?: (percent: number) => void,
  options: { get?: typeof https.get; idleMs?: number } = {},
): Promise<void> {
  const get = options.get ?? https.get;
  const idleMs = options.idleMs ?? DOWNLOAD_IDLE_MS;

  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(url, resolve);
    request.on("error", reject);
    request.setTimeout(idleMs, () => request.destroy(new Error("the download stopped")));
  });

  const location = res.headers.location;
  if ((res.statusCode === 301 || res.statusCode === 302) && location) {
    res.resume();
    return downloadFile(location, destPath, onProgress, options);
  }
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`Download failed: HTTP ${res.statusCode}`);
  }

  const totalBytes = parseInt(res.headers["content-length"] || "0", 10);
  let downloadedBytes = 0;
  res.on("data", (chunk: Buffer) => {
    downloadedBytes += chunk.length;
    if (totalBytes > 0) onProgress?.((downloadedBytes / totalBytes) * 100);
  });

  try {
    // Fails when the connection ends halfway, where a plain pipe() never ends.
    await pipeline(res, fs.createWriteStream(destPath));
  } catch (err) {
    fs.rmSync(destPath, { force: true });
    throw err;
  }
}

/** In the background: unpacking takes a while, and a sign-in may be waiting for its answer. */
function extractZip(zipPath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const { command, args } = unzipCommand(zipPath, destDir, os.platform());
    execFile(command, args, (err) => {
      if (err) reject(new Error(`Failed to extract ZIP: ${err}`));
      else resolve();
    });
  });
}
