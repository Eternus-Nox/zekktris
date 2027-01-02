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
ls "$WORK/all"
for note in LICENSE.txt CREDITS.html; do [ ! -f "$WORK/all/$note" ] || cp "$WORK/all/$note" "$TO"; done
# The crate reads here which version lies in front of it, and would load another one if it found nothing.
echo "{\"type\":\"minimal\",\"name\":\"cef_binary_${VERSION}_linux64_minimal\",\"sha1\":\"\"}" > "$TO/archive.json"

# The words by which Chromium finds wrong ones (src/engine/cef/spelling.rs), from the place where its makers keep them. This
# is the version that belongs to Chromium 150: a newer one may look for other names (spellcheck_common.cc). The note says
# under which terms they are given away.
WORDS=https://chromium.googlesource.com/chromium/deps/hunspell_dictionaries/+/cccf64a8acc951afe3f47fee023908e55699bc58
mkdir -p "$TO/Dictionaries"
while read -r sum name; do
  curl -fsSL --retry 5 --retry-all-errors "$WORDS/$name?format=TEXT" | base64 -d > "$TO/Dictionaries/$name"
  echo "$sum  $TO/Dictionaries/$name" | sha256sum --check
done << LIST
a075b01d9b015c616511a9e87da77da3d9881621db32f584e4606ddabf1c1100 en-US-10-1.bdic
eaed4a709abdbd2f14aa143f25fe9c4c1b44591c7cb1942f75f968fb2fcd3cf8 en-GB-10-1.bdic
0820d1fbc03198ef2933d3a6aed58a21dca5bb901af2c1db02346a496d4b7bdc en-CA-10-1.bdic
9e045c63b05e5435cd2045c8db9e2e15239a896d3363298fcbba2a3890d74eb1 en-AU-10-1.bdic
168b4c01cb841f766a72f310b065c04d09cff46376c37a81d799593ce751c371 README_en_US.txt
LIST
