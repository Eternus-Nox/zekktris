#!/bin/bash
# Makes the icons of the Mac app from the website's, and the one both systems show beside the clock. They are in git: run
# this only when that one has changed.
set -euo pipefail
cd "$(dirname "$0")"
website=../../../apps/web/public/icon.svg
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# In the Dock and the Finder a tenth stays free on every side. The website's icon fills its whole square.
sed 's/viewBox="0 0 1024 1024"/viewBox="-124 -124 1272 1272"/' "$website" > "$work/icon.svg"
mkdir "$work/icon.iconset"
# The Dock never shows more than 256 dots, so the largest one of Apple's list would only make the app bigger.
for size in 16 32 128 256; do
  sips -s format png -z "$size" "$size" "$work/icon.svg" --out "$work/icon.iconset/icon_${size}x${size}.png"
  sips -s format png -z "$((size * 2))" "$((size * 2))" "$work/icon.svg" --out "$work/icon.iconset/icon_${size}x${size}@2x.png"
done > /dev/null
iconutil --convert icns "$work/icon.iconset" --output icon.icns

# Beside the clock until the website has drawn its own, as full as that one.
sips -s format png -z 128 128 "$website" --out ../icon.png > /dev/null
