#!/usr/bin/env bash
# The finished AppImage, started on a system that is not the one it was built
# on, before a release is published (.github/workflows/release.yml).
#
#   appimage-smoke.sh <file.AppImage> ubuntu|arch
#
# window-smoke.sh starts the app as cargo builds it. The AppImage is changed
# after that, and v0.4.2 to v0.4.4 shipped one that could not connect and, in
# v0.4.4, showed no window either, with every check green.
#
# Needs: docker, and FUSE (/dev/fuse), as the AppImage mounts itself.
set -euo pipefail

APPIMAGE=$(realpath "$1")
REPO=$(realpath "$(dirname "$0")/../..")

# The virtual display, and what a desktop has and an AppImage leaves to it.
case "$2" in
  ubuntu)
    IMAGE=ubuntu:24.04
    INSTALL="apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      xvfb xauth dbus libfuse2t64 fuse3 libegl1 libgles2 libgl1 libgbm1 fontconfig fonts-dejavu-core \
      libfribidi0 libharfbuzz0b libx11-xcb1 shared-mime-info > /dev/null
      # Ubuntu 26.04, which GitHub runs this on, has an AppArmor rule for the
      # program at this path. It reaches into the container and refuses the
      # mount there, so the program gets another path.
      mv /usr/bin/fusermount3 /usr/bin/fusermount3.real
      ln -s fusermount3.real /usr/bin/fusermount3"
    ;;
  arch)
    IMAGE=ghcr.io/archlinux/archlinux:latest
    INSTALL="pacman -Syu --noconfirm --needed \
      xorg-server-xvfb xorg-xauth dbus fuse2 gtk3 ttf-dejavu > /dev/null"
    ;;
  *)
    echo "appimage-smoke.sh: no such system: $2" >&2
    exit 2
    ;;
esac

# Not as root, as nobody runs it that way. SYS_ADMIN is for the mount.
docker run --rm --init -e SMOKE_TIMEOUT --device /dev/fuse --cap-add SYS_ADMIN \
  --security-opt apparmor=unconfined \
  -v "$APPIMAGE:/app/sjs.AppImage:ro" -v "$REPO/scripts:/app/scripts:ro" \
  "$IMAGE" bash -euc "
    $INSTALL
    useradd -m tester
    runuser -u tester -- /app/scripts/ci/window-smoke.sh /app/sjs.AppImage
  "
echo "$(basename "$APPIMAGE") starts on $2"
