/**
 * Two things about the window that can be read from the sources. Whether the
 * window really comes up is `scripts/ci/window-smoke.sh`, which runs it.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const root = path.join(__dirname, "..", "..", "..");

describe("the window's entry script", () => {
  it("mounts the app the Svelte 5 way", () => {
    const entry = fs.readFileSync(path.join(root, "src", "ui", "src", "main.ts"), "utf-8");
    const code = entry.replace(/\/\/.*$/gm, "");

    // `new App(...)` type-checks and throws at start: the window stays empty.
    assert.equal(/new\s+App\s*\(/.test(code), false);
    assert.match(code, /mount\(App,/);
  });
});

describe("the window's content security policy", () => {
  const config = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf-8"),
  );
  const { csp, dangerousDisableAssetCspModification } = config.app.security;

  it("lets only the app's own scripts run", () => {
    assert.equal(csp["default-src"], "'self'");
    assert.equal(csp["script-src"], "'self'");
    assert.equal(csp["object-src"], "'none'");
  });

  it("lets the page talk to the app and to nothing else", () => {
    // `ipc:` on macOS and Linux, `http://ipc.localhost` on Windows.
    assert.equal(csp["connect-src"], "ipc: http://ipc.localhost");
  });

  it("keeps Tauri from adding a nonce to the style rule", () => {
    // With a nonce in it, 'unsafe-inline' no longer counts and the style
    // attributes Svelte writes are refused.
    assert.deepEqual(dangerousDisableAssetCspModification, ["style-src"]);
    assert.match(csp["style-src"], /'unsafe-inline'/);
  });
});
