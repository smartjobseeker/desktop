# Building from Source

You can build Smart Job Seeker from source instead of using a pre-built binary. This gives you full control over what you're running.

## Prerequisites

- **Node.js 20+** — [nodejs.org](https://nodejs.org/)
- **Rust 1.77+** — `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`
- **Platform-specific dependencies** (see below)

### macOS

```bash
xcode-select --install
```

### Linux (Debian/Ubuntu)

```bash
sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf xdotool
```

`xdotool` is a runtime dependency: the sidecar uses it to send keystrokes and
clicks as real X11 input.
The .deb / .rpm bundles declare it as a hard dep, but you'll also need it
locally during `npm run dev`.

### Per-platform keystroke injection

The sidecar prefers OS-level keyboard injection (real keypresses, not CDP)
when typing into the live browser, falling back to CDP if unavailable:

| Platform | Tool | Notes |
| --- | --- | --- |
| Linux | `xdotool` | Install via package manager; declared as deb/rpm dep |
| macOS | `osascript` | Built in; off until turned on (below). The first use asks for Accessibility permission. If denied, falls back to CDP |
| Windows | PowerShell `SendKeys` | Built in; off until turned on (below) |

On macOS and Windows, typing and clicking through the system are off on a
device until its owner ticks **Type and click through macOS** (or Windows) in
the app; until then both go through CDP (`systemInput` in the settings file,
`src/main/tunnel/input-gate.ts`). Their scripts had not run on either system
when they were written, so each device is turned on in a watched first run.
Every keystroke asks first whether our browser is the app in front, and a
text stopped part of the way is finished through CDP from where it stopped
(`src/main/typing-scripts.ts`).

### Signing in

**Sign in** gets a device key without pasting one (`src/main/sign-in.ts`). The
app opens `/connect-device` on the chosen server in the system's browser and
listens on a free port of 127.0.0.1. After **Allow**, the browser brings a
one-time code to that port, and the app trades it at `/api/device-sign-in` for
a device key. A server from before this existed is recognized, and the app then
asks for a pasted key.

### Where the device key is kept

The sidecar keeps the device keys in the system's own protected storage and
leaves the settings file (`config.json`) without them:

| Platform | Store | Tool |
| --- | --- | --- |
| macOS | the login keychain (entry `sjs-desktop`) | `security`, built in |
| Windows | data protection of the signed-in user (DPAPI); the protected text sits in `config.json` | PowerShell, built in |
| Linux | the secret service (GNOME Keyring, KWallet) | `secret-tool`, from `libsecret-tools` (Debian, Ubuntu) or `libsecret` (Fedora); the `.deb` and `.rpm` recommend it |

The plain copy leaves the file only after the key was stored and read back,
the same. Where that fails (no keyring, the tool missing) the key stays in
`config.json`, which only its owner can read, and the Activity Log says so.
`SJS_KEYS_IN_FILE=1` keeps the keys in the file on purpose, and brings them
back from the store on the next start.

The store keeps the keys encrypted at rest. It does not hide them from other
programs running as the same user: on each system those can ask the same tool.

### Windows

- [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with the "Desktop development with C++" workload
- [WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (pre-installed on Windows 10/11)

## Build

```bash
git clone https://github.com/smartjobseeker/desktop.git
cd desktop

# Install dependencies
npm install
cd src/ui && npm install && cd ../..

# Build everything (sidecar + UI + Tauri app)
npm run build
```

The installer will be in `src-tauri/target/release/bundle/`:

- **macOS**: `.dmg` in `bundle/dmg/`
- **Windows**: `.msi` in `bundle/msi/` and `.exe` in `bundle/nsis/`
- **Linux**: `.deb` in `bundle/deb/` and `.AppImage` in `bundle/appimage/`

On Linux, set `PATCHELF` for the build, or the AppImage gets a sidecar that
ends at once (`scripts/ci/patchelf-except-sidecar.sh` says why):

```bash
PATCHELF="$PWD/scripts/ci/patchelf-except-sidecar.sh" npm run build
./scripts/ci/appimage-smoke.sh src-tauri/target/release/bundle/appimage/*.AppImage arch   # or ubuntu
```

## Development

```bash
# Run the sidecar directly (no Tauri, quickest iteration)
npm run dev

# Run the sidecar in IPC mode (stdin/stdout JSON)
npm run dev:sidecar

# Run the full Tauri app (requires Rust toolchain)
npm run tauri:dev
```

## Checks

```bash
./scripts/ci/check.sh          # types, lint, format, unit tests, the Rust lints
./scripts/ci/window-smoke.sh   # the window itself, on a virtual display (Linux)
```

The smoke test builds the UI and the app, starts it under `xvfb-run` and waits
for the UI to report that it is up. It is the only check that runs the UI: an
empty window, or a Content Security Policy (`app.security.csp` in
`tauri.conf.json`) that stops the UI's script or its calls to the app, fails
there and nowhere else. `npm run tauri:dev` loads the page from the vite dev
server, where Tauri applies no policy, so a policy change is only seen in a
build.

The `key-store` job in `.github/workflows/test.yml` stores and reads back a
key in the real store on Windows, macOS and Linux. Locally:
`SJS_TEST_REAL_KEY_STORE=1 npx tsx --test src/main/__tests__/key-store.real.test.ts`
(it writes an entry of its own to your keychain and removes it).

## Releasing

Create a new release with:

```bash
npm run release              # bump pre-release: beta.3 → beta.4
npm run release -- patch     # promote to stable: 0.4.0-beta.4 → 0.4.0
npm run release -- minor     # minor bump: 0.4.0 → 0.5.0
npm run release -- major     # major bump: 0.4.0 → 1.0.0
```

This bumps the version in `tauri.conf.json` and `package.json`, commits, tags, and pushes. The `v*` tag triggers a [GitHub Actions workflow](.github/workflows/release.yml) that builds the installers for all platforms into a draft release, starts the finished AppImage on Ubuntu and Arch, opens the app's Chrome on Ubuntu 24.04 and 26.04 from the AppImage and from the `.deb` (`scripts/ci/chrome-smoke.sh`), and publishes the release only when all of that worked. When a job fails for a reason outside the code, run the failed jobs again (`gh run rerun <id> --failed`): the draft is still there.

To try all of that without a release, run the workflow by hand: `gh workflow run release.yml`. It deletes its draft at the end.

Add `--yes` to skip the confirmation prompt.

## Verifying the build

The JavaScript sidecar bundle is deterministic (produced by esbuild). You can verify it matches a release:

```bash
# Check out the release tag
git checkout v0.1.0

# Build just the JS bundle
npm run sidecar:bundle

# Compare hash
sha256sum dist/sidecar-bundle.cjs
```

The compiled Tauri binary is not bit-for-bit reproducible due to Rust compiler non-determinism, but the sidecar bundle hash confirms the application logic matches the source.
