#!/bin/bash
# Builds the app for the tests: target/Test.app, with made-up devices and a door for scripts (src/stand_in.rs).
# It has an id of its own, so it never touches what the real app has stored, and no scheme, so macOS never hands it
# somebody's link. `ZK_TEST_ID` is another id, test.zekktris.…, for whoever runs the tests from two folders at once: two
# apps with the same one would take away each other's settings.
set -euo pipefail
cd "$(dirname "$0")/.."

cargo build --features stand-in "$@"
inside=target/Test.app/Contents
mkdir -p "$inside/MacOS"
cp "${CARGO_TARGET_DIR:-target}/debug/zekktris-desktop" "$inside/MacOS/zekktris-desktop"
cp pack/mac/Info.plist "$inside/Info.plist"
plutil -replace CFBundleIdentifier -string "${ZK_TEST_ID:-test.zekktris.desktop}" "$inside/Info.plist"
plutil -replace CFBundleName -string "Zekktris Test" "$inside/Info.plist"
plutil -remove CFBundleURLTypes "$inside/Info.plist"
plutil -insert LSUIElement -bool true "$inside/Info.plist"
codesign --force --sign - target/Test.app
