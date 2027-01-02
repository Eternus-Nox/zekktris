#!/bin/bash
# Loads Chromium for Linux as OBS Studio builds it, with H.264 and AAC, and lays its files where the crate `cef` looks for
# them. Then build with CEF_PATH=<folder>.
#   get-cef.sh <folder>
set -euo pipefail
NAME=cef_binary_7871_linux_x86_64_v2.tar.xz
SHA256=3f5c74f8c4c4b24dbbe9ff4cff7ba764aa4d0a72127b96976342e4360e435db3
VERSION=150.0.0+gabc1ece+chromium-150.0.7871.287
TO=$1

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
curl -fsSL --retry 3 -o "$WORK/$NAME" "https://cdn-fastly.obsproject.com/downloads/$NAME"
echo "$SHA256  $WORK/$NAME" | sha256sum --check
mkdir -p "$WORK/all" "$TO"
tar -xJf "$WORK/$NAME" -C "$WORK/all" --strip-components=1
cp -R "$WORK/all/Release/." "$WORK/all/Resources/." "$TO"
# The crate reads here which version lies in front of it, and would load another one if it found nothing.
echo "{\"type\":\"minimal\",\"name\":\"cef_binary_${VERSION}_linux64_minimal\",\"sha1\":\"\"}" > "$TO/archive.json"
