#!/bin/bash
# Packs the trial as people would get it, as one file that runs by itself (an AppImage).
#   pack.sh <folder with the program and Chromium's files> <the new file>
set -euo pipefail
FROM=$1; TO=$2
TOOL=https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
TOOL_SHA256=ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0
START=https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
START_SHA256=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d
here=$(cd "$(dirname "$0")" && pwd)

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
curl -fsSL --retry 3 -o "$WORK/tool" "$TOOL"
curl -fsSL --retry 3 -o "$WORK/start" "$START"
printf '%s  %s\n' "$TOOL_SHA256" "$WORK/tool" "$START_SHA256" "$WORK/start" | sha256sum --check
chmod +x "$WORK/tool"

APP=$WORK/app
mkdir "$APP"
for name in zekktris-trial-linux libcef.so libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1 vk_swiftshader_icd.json \
  chrome_100_percent.pak chrome_200_percent.pak resources.pak icudtl.dat v8_context_snapshot.bin locales; do
  cp -R "$FROM/$name" "$APP/"
done
ln -s zekktris-trial-linux "$APP/AppRun"
cp "$here/../pack/icon.png" "$APP/zekktris-trial.png"
cat > "$APP/zekktris-trial.desktop" <<ENTRY
[Desktop Entry]
Type=Application
Name=Zekktris Trial
Exec=zekktris-trial-linux
Icon=zekktris-trial
Categories=Network;
ENTRY
du -sh --apparent-size "$APP"
du -ab --apparent-size "$APP" | sort -rn | sed -n '2,12p' | sed "s|$APP/||"
ARCH=x86_64 "$WORK/tool" --appimage-extract-and-run --no-appstream --runtime-file "$WORK/start" "$APP" "$TO" > /dev/null
ls -l "$TO"
