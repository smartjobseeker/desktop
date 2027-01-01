#!/usr/bin/env bash
# The app's own Chrome, downloaded and opened by the finished app on a real
# Ubuntu, before a release is published (.github/workflows/release.yml).
#
#   chrome-smoke.sh <file.AppImage> <file.deb>
#
# Ubuntu, since 23.10, stops a Chrome in the home folder unless an AppArmor
# profile allows it (src/main/chrome-sandbox.ts). Up to v0.4.5 the app did not
# know: signing in worked and every import failed. So the AppImage has to say
# what to run, and that has to help; and after installing the .deb Chrome has
# to start as it is. Not in a container: the rule is the host's.
#
# It installs the .deb and an AppArmor profile, so it runs in CI only.
# Needs: sudo without a password, node, xvfb-run, unzip.
set -euo pipefail

if [ -z "${CI:-}" ]; then
  echo "chrome-smoke.sh changes the system it runs on: CI only" >&2
  exit 2
fi

APPIMAGE=$(realpath "$1")
DEB=$(realpath "$2")
HERE=$(realpath "$(dirname "$0")")
PROFILE=/etc/apparmor.d/sjs-desktop-chrome
WORK=$(mktemp -d)
cd "$WORK"
export SJS_KEYS_IN_FILE=1

"$APPIMAGE" --appimage-extract usr/bin/sjs-sidecar > /dev/null
echo "== the AppImage"
xvfb-run -a node "$HERE/chrome-smoke.mjs" squashfs-root/usr/bin/sjs-sidecar blocked

echo "== the .deb"
sudo apparmor_parser --remove "$PROFILE"
sudo rm "$PROFILE"
sudo apt-get install -y -qq "$DEB" > /dev/null
xvfb-run -a node "$HERE/chrome-smoke.mjs" /usr/bin/sjs-sidecar allowed

echo "== the .deb, removed"
sudo apt-get remove -y -qq "$(dpkg-deb --field "$DEB" Package)" > /dev/null
if [ -e "$PROFILE" ] || sudo grep -q '^sjs-desktop-chrome ' /sys/kernel/security/apparmor/profiles; then
  echo "chrome smoke test: removing the package left its AppArmor profile" >&2
  exit 1
fi
echo "chrome smoke test: passed on $(. /etc/os-release && echo "$PRETTY_NAME")"
