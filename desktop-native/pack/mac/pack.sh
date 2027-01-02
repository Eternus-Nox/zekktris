#!/bin/bash
# Packs the app for Macs, one program for both kinds of processor: a disk image for people, and a zip for updates.
#
#   bash pack/mac/pack.sh                               a try. Nobody has signed it, so other Macs refuse it
#   SIGN_AS="Developer ID Application: …" NOTARY=zekktris bash pack/mac/pack.sh     for people
#
# NOTARY is the name under which the access to Apple's check is kept in the keychain. Once, by hand:
#   xcrun notarytool store-credentials zekktris
set -euo pipefail
cd "$(dirname "$0")/../.."

version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -1)
out=target/mac
app=$out/Zekktris.app
rm -rf target/mac
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

# What it runs on stands in Info.plist, and the linker has to know it too.
MACOSX_DEPLOYMENT_TARGET=$(plutil -extract LSMinimumSystemVersion raw pack/mac/Info.plist)
export MACOSX_DEPLOYMENT_TARGET
# Otherwise the program would name the home folder of whoever has built it.
export RUSTFLAGS="--remap-path-prefix=$HOME=home"
for processor in aarch64 x86_64; do
  cargo build --release --locked --target "$processor-apple-darwin"
done
lipo -create -output "$app/Contents/MacOS/zekktris-desktop" target/{aarch64,x86_64}-apple-darwin/release/zekktris-desktop

cp pack/mac/icon.icns "$app/Contents/Resources/Zekktris.icns"
cp pack/mac/Info.plist "$app/Contents/"
for name in CFBundleShortVersionString CFBundleVersion; do
  plutil -replace "$name" -string "$version" "$app/Contents/Info.plist"
done

# The hardened runtime also for a try: what it forbids should show before the release.
sign() {
  local stamp=--timestamp
  [ -n "${SIGN_AS:-}" ] || stamp=--timestamp=none
  codesign --force --options runtime "$stamp" --sign "${SIGN_AS:--}" "$@"
}
# Apple looks at it and gives a ticket, which then sticks to the app or the disk image.
ask_apple() {
  [ -n "${NOTARY:-}" ] || return 0
  xcrun notarytool submit "$1" --keychain-profile "$NOTARY" --wait
  xcrun stapler staple "$2"
}

sign --entitlements pack/mac/entitlements.plist "$app"
if [ -n "${NOTARY:-}" ]; then
  ditto -c -k --keepParent "$app" "$out/for-apple.zip"
  ask_apple "$out/for-apple.zip" "$app"
  rm "$out/for-apple.zip"
fi
# A zip can't carry a ticket, but the app in it does.
ditto -c -k --keepParent "$app" "$out/Zekktris-$version.zip"

mkdir "$out/image"
ditto "$app" "$out/image/Zekktris.app"
ln -s /Applications "$out/image/Applications"
hdiutil create -quiet -volname Zekktris -srcfolder "$out/image" -format ULMO "$out/Zekktris-$version.dmg"
rm -rf target/mac/image
if [ -n "${SIGN_AS:-}" ]; then
  sign "$out/Zekktris-$version.dmg"
  ask_apple "$out/Zekktris-$version.dmg" "$out/Zekktris-$version.dmg"
fi

# ── What came out ──
codesign --verify --deep --strict "$app"
[ "$(lipo -archs "$app/Contents/MacOS/zekktris-desktop" | wc -w)" -eq 2 ]
if grep -q "$HOME" "$app/Contents/MacOS/zekktris-desktop"; then
  echo "The program names $HOME. Everybody could read that." >&2
  exit 1
fi
if [ -n "${NOTARY:-}" ]; then
  # The question every other Mac asks.
  spctl --assess --type execute "$app"
else
  echo "Apple hasn't looked at it: not for people."
fi
echo "Version $version:"
for file in "$out/Zekktris-$version."{dmg,zip}; do
  echo "  $file  $(stat -f %z "$file") bytes  $(shasum -a 256 "$file" | cut -c1-64)"
done
