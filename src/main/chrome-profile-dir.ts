/**
 * Where each Chrome profile of this device lives.
 *
 * An import runs in a profile of its own per account profile
 * (`~/.sjs/chrome-profiles/profile-<id>`), so two profiles keep their sign-ins
 * apart. "Open Browser" in the app knows no profile id and used to open a
 * third place, the shared directory (`~/.sjs/chrome-user-data`). Someone who
 * followed the setup steps signed in to their job sites there, and the first
 * import then ran signed out in a directory that did not exist yet.
 *
 * Two rules close that:
 *
 * - The first profile that runs on a device takes the shared directory over,
 *   sign-ins included (`adoptSharedProfile`). Only the first: a second
 *   profile starts empty, as before.
 * - The profile an import last ran in is remembered, and "Open Browser" opens
 *   that one (`lastProfileKey`). Until an import has run it opens the shared
 *   directory, which the first import then takes over.
 *
 * Both go for the device owner's own imports. Somebody the device is shared
 * with runs imports here too, in a profile of theirs, and the owner's sign-ins
 * must not end up in that one (`followImport`).
 */

import fs from "fs";
import os from "os";
import path from "path";

function sjsDir(home: string): string {
  return path.join(home, ".sjs");
}

/** The directory "Open Browser" used on its own, and sessions without a profile id still use. */
export function sharedProfileDir(home: string = os.homedir()): string {
  return path.join(sjsDir(home), "chrome-user-data");
}

function profilesRoot(home: string): string {
  return path.join(sjsDir(home), "chrome-profiles");
}

/** A profile key as a directory name: anything but letters, digits, `_` and `-` is dropped. */
function safeKey(profileKey: string | undefined): string {
  return profileKey?.replace(/[^a-zA-Z0-9_-]/g, "") || "";
}

/** The Chrome user-data directory for a profile key, or the shared one without a key. */
export function profileDirFor(profileKey: string | undefined, home: string = os.homedir()): string {
  const key = safeKey(profileKey);
  return key ? path.join(profilesRoot(home), key) : sharedProfileDir(home);
}

/**
 * An import starts in this profile: from now on it is the one "Open Browser"
 * opens. Not when the server says that the import is somebody else's. An older
 * server does not say whose it is, and then every import counts, as before.
 */
export function followImport(
  profileKey: string | undefined,
  options: { ownersImport?: boolean; home?: string; log?: (message: string) => void } = {},
): void {
  if (options.ownersImport === false) {
    forgetProfileKey(profileKey, options.home);
    return;
  }
  adoptSharedProfile(profileKey, options);
  rememberProfileKey(profileKey, options.home);
}

/**
 * Give the shared directory to `profileKey` when it is the first profile to
 * run on this device. Returns whether the directory was taken over.
 *
 * A rename, so the sign-ins exist in one place afterwards. Chrome must not be
 * running in the shared directory; the app closes its own browser window
 * before it connects. When the rename fails (the directory is still in use,
 * say) the import starts in an empty profile, which is what it did before.
 * Never throws.
 */
export function adoptSharedProfile(
  profileKey: string | undefined,
  options: { ownersImport?: boolean; home?: string; log?: (message: string) => void } = {},
): boolean {
  const home = options.home ?? os.homedir();
  const key = safeKey(profileKey);
  if (!key) return false;

  const shared = sharedProfileDir(home);
  const root = profilesRoot(home);
  // Nothing in here may stop the import: whatever goes wrong, it starts in an
  // empty profile, which is what it did before.
  try {
    if (!fs.existsSync(shared)) return false;
    // Another profile has run here already: the shared sign-ins are not this one's to take.
    // Unless those were all of other people, whose imports leave no last profile.
    const others = fs.existsSync(root)
      ? fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      : [];
    const onlyOtherPeoples = options.ownersImport === true && !fs.existsSync(lastProfileFile(home));
    if (others.length > 0 && !onlyOtherPeoples) return false;
    if (fs.existsSync(path.join(root, key))) return false;

    fs.mkdirSync(root, { recursive: true });
    fs.renameSync(shared, path.join(root, key));
    options.log?.(`This device's browser profile, with its sign-ins, is now the one imports use`);
    return true;
  } catch (err) {
    options.log?.(
      `Could not take over the browser profile (${err instanceof Error ? err.message : String(err)}); starting with an empty one`,
    );
    return false;
  }
}

function lastProfileFile(home: string): string {
  return path.join(sjsDir(home), "last-profile");
}

/** Note the profile an import runs in, for "Open Browser". */
export function rememberProfileKey(
  profileKey: string | undefined,
  home: string = os.homedir(),
): void {
  const key = safeKey(profileKey);
  if (!key) return;
  try {
    fs.mkdirSync(sjsDir(home), { recursive: true });
    fs.writeFileSync(lastProfileFile(home), key);
  } catch {
    // Only a convenience: without it "Open Browser" opens the shared directory.
  }
}

/**
 * Stop "Open Browser" from opening this profile, which turns out to be somebody
 * else's: an app from before `ownersImport` remembered theirs like any other.
 */
function forgetProfileKey(profileKey: string | undefined, home: string = os.homedir()): void {
  const key = safeKey(profileKey);
  try {
    if (key && fs.readFileSync(lastProfileFile(home), "utf-8").trim() === key) {
      fs.rmSync(lastProfileFile(home));
    }
  } catch {
    // Nothing was remembered.
  }
}

/** The profile an import last ran in, while its directory is still there. */
export function lastProfileKey(home: string = os.homedir()): string | undefined {
  try {
    const key = safeKey(fs.readFileSync(lastProfileFile(home), "utf-8").trim());
    return key && fs.existsSync(path.join(profilesRoot(home), key)) ? key : undefined;
  } catch {
    return undefined;
  }
}
