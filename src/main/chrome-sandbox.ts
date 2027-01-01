/**
 * Whether the system lets the app's Chrome start.
 *
 * Chrome's sandbox is built from user namespaces. Ubuntu, since 23.10, refuses
 * those to every program without an AppArmor profile that allows them. It ships
 * one for Google Chrome in /opt, and none for a Chrome in the home folder, so
 * ours ends at once with "No usable sandbox".
 *
 * The .deb installs a profile (src-tauri/linux). An AppImage cannot, as that
 * takes root, so there the app shows the command that does. Chrome would also
 * start with --no-sandbox, without what keeps a web page out of the rest of the
 * computer: not an option for a browser that opens other people's pages.
 */

import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { getCfTInstallDir } from "./chrome-for-testing";

const RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const INSTALLED_PROFILE = "/etc/apparmor.d/sjs-desktop-chrome";

/** As in src-tauri/linux/chrome.apparmor, which the .deb installs; a test compares them. */
export const CHROME_PROFILE = `abi <abi/4.0>,
include <tunables/global>

profile sjs-desktop-chrome @{HOME}/.local/share/sjs-desktop/chrome-for-testing/chrome-linux64/chrome flags=(unconfined) {
  userns,

  include if exists <local/sjs-desktop-chrome>
}
`;

/** What Chrome says on stderr when it is refused its sandbox. */
export function isSandboxRefusal(stderr: string): boolean {
  return stderr.includes("No usable sandbox");
}

/** What an import, or "Open Browser", reports when Chrome is refused its sandbox. */
export const BLOCKED_MESSAGE =
  "This computer's system blocks the app's browser. Open the Smart Job Seeker app there: it shows how to allow it.";

/**
 * Whether the system stops this Chrome. Starts it once, without a window, as
 * only that tells: which profiles are loaded is for root to see. Done only
 * where the restriction is on, so nowhere but on Ubuntu and its relatives.
 */
export async function isChromeBlocked(
  chromePath: string,
  { restriction = RESTRICTION, timeoutMs = 20_000 } = {},
): Promise<boolean> {
  try {
    if (fs.readFileSync(restriction, "utf-8").trim() !== "1") return false;
  } catch {
    return false; // no such rule on this system
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "sjs-chrome-check-"));
  try {
    return await new Promise<boolean>((resolve) => {
      const chrome = spawn(
        chromePath,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-first-run",
          `--user-data-dir=${profileDir}`,
          "--dump-dom",
          "about:blank",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let stderr = "";
      chrome.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-4000);
      });
      // Anything else that goes wrong is not this, and an import reports it.
      const timer = setTimeout(() => chrome.kill("SIGKILL"), timeoutMs);
      chrome.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      chrome.on("close", () => {
        clearTimeout(timer);
        resolve(isSandboxRefusal(stderr));
      });
    });
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** AppArmor knows @{HOME} as /home/<name>. Any other home folder is named in full. */
export function profileFor(home: string): string {
  if (/^\/home\/[^/]+$/.test(home)) return CHROME_PROFILE;
  return CHROME_PROFILE.replace(/@\{HOME\}(\S+)/, (_, rest) => `"${home}${rest}"`);
}

/**
 * Write the profile next to the browser's folder and give the command that
 * installs it, for the person to run: the app never asks for root itself.
 */
export function prepareAllowCommand(
  dir = path.dirname(getCfTInstallDir()),
  home = fs.realpathSync(os.homedir()),
): string {
  const file = path.join(dir, "chrome.apparmor");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, profileFor(home));
  const quoted = `'${file.replaceAll("'", `'\\''`)}'`;
  return (
    `sudo install -m 644 ${quoted} ${INSTALLED_PROFILE}` +
    ` && sudo apparmor_parser -r ${INSTALLED_PROFILE}`
  );
}
