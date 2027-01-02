#!/bin/bash
# Lays the program and what it needs of Chromium into one folder, as on a computer where it is installed, and packs the same
# once more as one file that runs by itself (an AppImage).
#   pack.sh <the program> <folder with Chromium's files> <the new folder> <the new file>
set -euo pipefail
PROGRAM=$1; CHROMIUM=$2; APP=$3; PACKED=$4
TOOL=https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
TOOL_SHA256=ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0
START=https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
START_SHA256=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
here=$(cd "$(dirname "$0")" && pwd)

mkdir "$APP"
cp "$PROGRAM" "$APP/"
for name in libcef.so libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1 vk_swiftshader_icd.json \
  chrome_100_percent.pak chrome_200_percent.pak resources.pak icudtl.dat v8_context_snapshot.bin locales; do
  cp -R "$CHROMIUM/$name" "$APP/"
done
# Seven eighths of the library are notes for whoever looks for faults in it.
strip --strip-unneeded "$APP"/*.so*

ln -s "$(basename "$PROGRAM")" "$APP/AppRun"
cp "$here/../pack/icon.png" "$APP/zekktris-trial.png"
cat > "$APP/zekktris-trial.desktop" <<ENTRY
[Desktop Entry]
Type=Application
Name=Zekktris Trial
Exec=$(basename "$PROGRAM")
Icon=zekktris-trial
Categories=Network;
ENTRY

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
curl -fsSL --retry 3 -o "$WORK/tool" "$TOOL"
curl -fsSL --retry 3 -o "$WORK/start" "$START"
printf '%s  %s\n' "$TOOL_SHA256" "$WORK/tool" "$START_SHA256" "$WORK/start" | sha256sum --check
chmod +x "$WORK/tool"
ARCH=x86_64 "$WORK/tool" --appimage-extract-and-run --no-appstream --runtime-file "$WORK/start" "$APP" "$PACKED" > "$WORK/said" 2>&1 || { cat "$WORK/said"; exit 1; }

echo "the folder: $(du -sb "$APP" | cut -f1) bytes, and the largest in it:"
du -ab "$APP" | sort -rn | sed -n '2,9p' | sed "s|$APP/||"
echo "packed: $(stat -c %s "$PACKED") bytes"
