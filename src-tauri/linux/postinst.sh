#!/bin/sh
# Let the app's Chrome start on Ubuntu 23.10 and newer (chrome.apparmor says
# why). Elsewhere the profile's rule does not exist and AppArmor would report
# an error about it at every boot, so it goes in only where it can be read.
# Nothing here may fail the installation: without the profile the app itself
# shows how to add it.
set -e

SOURCE=/usr/share/sjs-desktop/chrome.apparmor
TARGET=/etc/apparmor.d/sjs-desktop-chrome

if [ "$1" = configure ] && command -v apparmor_parser > /dev/null &&
  apparmor_parser --skip-kernel-load --skip-cache "$SOURCE" > /dev/null 2>&1; then
  cp "$SOURCE" "$TARGET" && chmod 644 "$TARGET" || true
  if [ "$(cat /sys/module/apparmor/parameters/enabled 2> /dev/null)" = Y ]; then
    apparmor_parser --replace --write-cache --skip-read-cache "$TARGET" ||
      echo "sjs-desktop: could not load $TARGET; it loads at the next start" >&2
  fi
fi

exit 0
