#!/bin/bash
# Packs the program for Windows into the one file that people load:
#   pack.sh <the program> <Microsoft's installer for WebView2> <where ours goes>
# First build the program (cargo build --release), and get the packer exactly as its lock file names it: (cd desktop && npm ci)
# On Windows this runs in the bash that Git brings. On Linux the packer needs wine.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/../.." && pwd)
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$app/Cargo.toml" | head -1)
work=$app/target/installer

rm -rf "$work"
mkdir -p "$work/app" "$work/build"
# It gets its real name from installer.nsh, in place of the one that somebody has there.
cp "$1" "$work/app/Zekktris.new.exe"
cp "$2" "$work/build/web-view.exe"
cp "$here/icon.ico" "$here/installer.nsh" "$work/build/"
cp "$here/installer.yml" "$work/electron-builder.yml"
cat > "$work/package.json" <<END
{ "name": "zekktris-desktop", "version": "$version", "description": "Zekktris", "author": "Zekktris" }
END
# Names without the folder before them: the packer is a program of Windows and doesn't know bash's names of folders.
(cd "$work" && node ../../../desktop/node_modules/electron-builder/cli.js --win nsis --x64 --prepackaged app --publish never)
mkdir -p "$(dirname "$3")"
cp "$work/dist/Zekktris-$version.exe" "$3"
echo "$(wc -c < "$3") bytes: $3"
