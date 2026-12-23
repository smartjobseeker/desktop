/**
 * The command that unpacks a zip archive.
 *
 * The paths run through the user's home folder, so they hold whatever the
 * account is called: O'Brien ends a quoted string. The command and its
 * arguments stay apart, for a run without a shell, and only PowerShell needs
 * the paths quoted.
 */
import { powerShellString } from "./send-keys-script";

export function unzipCommand(
  zipPath: string,
  destDir: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (platform === "win32") {
    const script = `Expand-Archive -Force -LiteralPath ${powerShellString(zipPath)} -DestinationPath ${powerShellString(destDir)}`;
    return { command: "powershell", args: ["-NoProfile", "-Command", script] };
  }
  return { command: "unzip", args: ["-o", "-q", zipPath, "-d", destDir] };
}
