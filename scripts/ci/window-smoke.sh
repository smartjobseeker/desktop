#!/usr/bin/env bash
# The app's window, for real: build the UI, the sidecar and the app, start it
# on a virtual display and wait for the UI to say it is up. Without a
# device key the window has to open by itself, and with one it stays hidden,
# until the app is started again: that ends at once and opens the first one's.
# It also opens when the sidecar stops, to say so.
#
#   window-smoke.sh          build the app and try that
#   window-smoke.sh <app>    try a finished app (appimage-smoke.sh does)
#
# Nothing else runs the UI. A start-up that threw left the window empty in
# three beta releases (the Svelte 4 way of mounting, under Svelte 5) while
# type check, lint and tests were green. This also covers the window's
# Content Security Policy: a policy that stops the UI's script, or its calls
# to the app, fails here.
#
# Needs: xvfb-run and dbus-run-session, and to build: node and the Tauri build
# dependencies.
# Linux only (the virtual display).
set -euo pipefail

cd "$(dirname "$0")/../.."

if [ $# -gt 0 ]; then
  APP=$1
else
  npm run ui:build
  # The sidecar as a node script: quick to build, and node is here anyway.
  npm run sidecar:dev
  # Debug profile with the UI bundled in, as a release has it (without the
  # feature the app loads the dev server's address instead).
  ( cd src-tauri && cargo build --features tauri/custom-protocol )
  APP="${CARGO_TARGET_DIR:-src-tauri/target}/debug/sjs-desktop"
fi

# A home of its own: the app reads and writes its settings there, not in the
# settings of whoever runs this.
SMOKE_HOME=$(mktemp -d)
trap 'rm -rf "$SMOKE_HOME"' EXIT

WAIT="${SMOKE_TIMEOUT:-120}"

# A browser that is there already, or the app starts to download one.
CHROME="$SMOKE_HOME/.local/share/sjs-desktop/chrome-for-testing"
mkdir -p "$CHROME/chrome-linux64"
touch "$CHROME/chrome-linux64/chrome"
printf '{ "version": "1.0", "checkedAt": "%s" }' "$(date -u +%FT%TZ)" > "$CHROME/metadata.json"

# The app says whether its window is open this many seconds after the UI came up.
START="SJS_WINDOW_SMOKE=2 '$APP'"
# The same, with a second copy started meanwhile. That one has to end by itself.
START_TWICE="SJS_WINDOW_SMOKE=8 '$APP' & sleep 3; timeout 20 '$APP' && wait %1"

# Run $1 and check that the window is $2, "open" or "hidden".
expect_window() {
  local said
  if ! said=$(HOME="$SMOKE_HOME" SJS_KEYS_IN_FILE=1 timeout "$WAIT" \
    xvfb-run -a dbus-run-session -- bash -c "$1"); then
    echo "$said"
    echo "window smoke test: $3, and the app failed or did not come up within $WAIT seconds" >&2
    exit 1
  fi
  echo "$said"
  if ! grep -q "the window is $2\$" <<< "$said"; then
    echo "window smoke test: $3, so the window should be $2" >&2
    exit 1
  fi
}

expect_window "$START" open "there is no device key"

mkdir -p "$SMOKE_HOME/.config/sjs-desktop"
cat > "$SMOKE_HOME/.config/sjs-desktop/config.json" <<'JSON'
{
  "server": "custom",
  "serverUrl": "ws://127.0.0.1:9/tunnel",
  "apiToken": "sjs_smoke",
  "apiTokens": { "custom": "sjs_smoke" },
  "autoConnect": false
}
JSON
# Hidden also says that the sidecar runs: the key is in the settings it sends.
expect_window "$START" hidden "there is a device key"
expect_window "$START_TWICE" open "the app was started a second time"

# A sidecar that ends at once, as in the AppImage of v0.4.2 to v0.4.4. The app
# starts the one beside it, which a finished AppImage gives no way to replace.
if [ $# -eq 0 ]; then
  cp "$APP" "$SMOKE_HOME/sjs-desktop"
  printf '#!/bin/sh\nexit 1\n' > "$SMOKE_HOME/sjs-sidecar"
  chmod +x "$SMOKE_HOME/sjs-sidecar"
  expect_window "SJS_WINDOW_SMOKE=2 '$SMOKE_HOME/sjs-desktop'" open "the sidecar stopped"
fi

echo "window smoke test: passed"
