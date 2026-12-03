#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

# A private bus and data directory exercise real encryption without touching a
# developer's login keyring or allowing plaintext storage as a test shortcut.
kalynt_keyring_dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kalynt-keyring.XXXXXX")
trap 'rm -rf "$kalynt_keyring_dir"' EXIT
export KALYNT_TEST_KEYRING_DIR="$kalynt_keyring_dir"
unset WAYLAND_DISPLAY
dbus-run-session -- bash -euo pipefail -c '
    export XDG_DATA_HOME="$KALYNT_TEST_KEYRING_DIR/data"
    export XDG_RUNTIME_DIR="$KALYNT_TEST_KEYRING_DIR/run"
    mkdir -p -m 700 "$XDG_DATA_HOME" "$KALYNT_TEST_KEYRING_DIR/control" "$XDG_RUNTIME_DIR"
    printf "%s" "kalynt-disposable-ci-keyring" | gnome-keyring-daemon --unlock --components=secrets --control-directory="$KALYNT_TEST_KEYRING_DIR/control"
    xvfb-run -a npm run test:smoke --workspace=apps/desktop -- --no-sandbox --disable-gpu --ozone-platform=x11 --password-store=gnome-libsecret
'
