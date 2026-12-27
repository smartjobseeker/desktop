/**
 * Which directory a browser profile lives in, in a scratch home directory.
 *
 * The case worth pinning: someone signs in to their job sites through "Open
 * Browser" before their first import. That import must find those sign-ins,
 * and "Open Browser" must open the profile imports use from then on. No
 * browser is started; the sign-ins are a file in the directory.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  adoptSharedProfile,
  followImport,
  lastProfileKey,
  profileDirFor,
  rememberProfileKey,
  sharedProfileDir,
} from "../chrome-profile-dir";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "profile-dir-test-"));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

/** Leave sign-ins in a directory, as a browser that ran there would. */
function signedIn(dir: string, as: string): void {
  fs.mkdirSync(path.join(dir, "Default"), { recursive: true });
  fs.writeFileSync(path.join(dir, "Default", "Cookies"), as);
}

function signIns(dir: string): string | null {
  const file = path.join(dir, "Default", "Cookies");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : null;
}

describe("the directory of a profile", () => {
  it("is its own under chrome-profiles, and the shared one without a key", () => {
    assert.equal(
      profileDirFor("profile-42", home),
      path.join(home, ".sjs", "chrome-profiles", "profile-42"),
    );
    assert.equal(profileDirFor(undefined, home), path.join(home, ".sjs", "chrome-user-data"));
    assert.equal(profileDirFor(undefined, home), sharedProfileDir(home));
  });

  it("cannot be steered outside chrome-profiles by the key", () => {
    assert.equal(
      profileDirFor("../../etc", home),
      path.join(home, ".sjs", "chrome-profiles", "etc"),
    );
    assert.equal(profileDirFor("../..", home), sharedProfileDir(home));
  });
});

describe("the first import after signing in through Open Browser", () => {
  it("takes the shared profile over, sign-ins included", () => {
    signedIn(sharedProfileDir(home), "signed in by hand");

    assert.equal(adoptSharedProfile("profile-42", { home }), true);

    assert.equal(signIns(profileDirFor("profile-42", home)), "signed in by hand");
    assert.equal(fs.existsSync(sharedProfileDir(home)), false);
  });

  it("leaves a second profile empty: the sign-ins went with the first", () => {
    signedIn(sharedProfileDir(home), "signed in by hand");
    adoptSharedProfile("profile-42", { home });
    // "Open Browser" before any import of the second profile uses the first's
    // directory, so nothing new appears in the shared one. Should one appear
    // anyway (a session without a profile id), it is still not the second's.
    signedIn(sharedProfileDir(home), "someone else");

    assert.equal(adoptSharedProfile("profile-43", { home }), false);

    assert.equal(signIns(profileDirFor("profile-43", home)), null);
    assert.equal(signIns(sharedProfileDir(home)), "someone else");
  });

  it("does not replace a profile that has run before", () => {
    signedIn(profileDirFor("profile-42", home), "from earlier imports");
    signedIn(sharedProfileDir(home), "signed in by hand");

    assert.equal(adoptSharedProfile("profile-42", { home }), false);

    assert.equal(signIns(profileDirFor("profile-42", home)), "from earlier imports");
  });

  it("does nothing when nobody opened the browser first", () => {
    assert.equal(adoptSharedProfile("profile-42", { home }), false);
    assert.equal(fs.existsSync(profileDirFor("profile-42", home)), false);
  });

  it("does nothing for a session without a profile id", () => {
    signedIn(sharedProfileDir(home), "signed in by hand");

    assert.equal(adoptSharedProfile(undefined, { home }), false);

    assert.equal(signIns(sharedProfileDir(home)), "signed in by hand");
  });

  it("says so and carries on when the directory cannot be moved", () => {
    signedIn(sharedProfileDir(home), "signed in by hand");
    // A file where the profiles directory should be made.
    fs.writeFileSync(path.join(home, ".sjs", "chrome-profiles"), "");
    const said: string[] = [];

    assert.equal(
      adoptSharedProfile("profile-42", { home, log: (message) => said.push(message) }),
      false,
    );

    assert.equal(said.length, 1);
    assert.match(said[0], /starting with an empty one/);
    assert.equal(signIns(sharedProfileDir(home)), "signed in by hand");
  });
});

describe("the profile Open Browser opens", () => {
  it("is the shared one until an import has run", () => {
    assert.equal(lastProfileKey(home), undefined);
    assert.equal(profileDirFor(lastProfileKey(home), home), sharedProfileDir(home));
  });

  it("is the one an import last ran in", () => {
    signedIn(profileDirFor("profile-42", home), "a");
    signedIn(profileDirFor("profile-43", home), "b");
    rememberProfileKey("profile-42", home);
    rememberProfileKey("profile-43", home);

    assert.equal(lastProfileKey(home), "profile-43");
  });

  it("is the shared one again when that profile's directory is gone", () => {
    signedIn(profileDirFor("profile-42", home), "a");
    rememberProfileKey("profile-42", home);
    fs.rmSync(profileDirFor("profile-42", home), { recursive: true });

    assert.equal(lastProfileKey(home), undefined);
  });

  it("follows the whole path: sign in, first import, open again", () => {
    // Open Browser before any import: the shared directory.
    const first = profileDirFor(lastProfileKey(home), home);
    signedIn(first, "signed in by hand");

    // The first import, as a session start does it.
    adoptSharedProfile("profile-42", { home });
    rememberProfileKey("profile-42", home);
    assert.equal(signIns(profileDirFor("profile-42", home)), "signed in by hand");

    // Open Browser afterwards: the profile the import ran in.
    assert.equal(profileDirFor(lastProfileKey(home), home), profileDirFor("profile-42", home));
  });
});

describe("an import of somebody the device is shared with", () => {
  const openBrowser = () => profileDirFor(lastProfileKey(home), home);
  /** A session start: the profile's directory is there once Chrome runs in it. */
  const importRuns = (profileKey: string, ownersImport?: boolean) => {
    followImport(profileKey, { ownersImport, home });
    fs.mkdirSync(profileDirFor(profileKey, home), { recursive: true });
  };

  it("leaves the owner's sign-ins where they are, for the owner's first import", () => {
    signedIn(openBrowser(), "the owner's");

    importRuns("profile-7", false);
    assert.equal(signIns(profileDirFor("profile-7", home)), null);
    assert.equal(signIns(openBrowser()), "the owner's");

    importRuns("profile-42", true);
    assert.equal(signIns(profileDirFor("profile-42", home)), "the owner's");
    assert.equal(openBrowser(), profileDirFor("profile-42", home));
  });

  it("does not change what Open Browser opens", () => {
    importRuns("profile-42", true);
    importRuns("profile-7", false);
    assert.equal(openBrowser(), profileDirFor("profile-42", home));
  });

  it("is no longer what Open Browser opens when an older app remembered it", () => {
    importRuns("profile-7");
    assert.equal(openBrowser(), profileDirFor("profile-7", home));
    importRuns("profile-7", false);
    assert.equal(openBrowser(), profileDirFor(undefined, home));
  });

  it("counts as the owner's when an older server does not say whose it is", () => {
    signedIn(openBrowser(), "signed in by hand");
    importRuns("profile-42");
    assert.equal(signIns(profileDirFor("profile-42", home)), "signed in by hand");
    importRuns("profile-43");
    assert.equal(openBrowser(), profileDirFor("profile-43", home));
  });
});
