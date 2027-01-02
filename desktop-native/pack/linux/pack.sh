#!/bin/bash
# What people get on Linux: one file that runs by itself (an AppImage), with the program and what it needs of Chromium.
#   pack.sh lay <the program> <folder with Chromium's files> <the new folder>     as it lies on a computer where it runs
#   pack.sh pack <the folder> <the new file>                                      the same as one file
set -euo pipefail
ID=com.zekktris.desktop
here=$(cd "$(dirname "$0")" && pwd)

lay() {
  local program=$1 chromium=$2 app=$3 name
  mkdir "$app"
  cp "$program" "$app/zekktris-desktop"
  for name in libcef.so libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1 vk_swiftshader_icd.json \
    chrome_100_percent.pak chrome_200_percent.pak resources.pak icudtl.dat v8_context_snapshot.bin locales Dictionaries; do
    cp -R "$chromium/$name" "$app/"
  done
  # Under which terms Chromium is given away.
  for name in LICENSE.txt CREDITS.html; do [ ! -f "$chromium/$name" ] || cp "$chromium/$name" "$app/"; done
  # Seven eighths of the library are notes for whoever looks for faults in it.
  strip --strip-unneeded "$app"/*.so*
  ln -s zekktris-desktop "$app/AppRun"
  cp "$here/../icon.png" "$app/$ID.png"
  # Helpers that put such files into the menu read it here. Without one the program does so itself (system/linux/desktop.rs).
  cat > "$app/$ID.desktop" << ENTRY
[Desktop Entry]
Type=Application
Name=Zekktris
Comment=Chat, voice and video for communities
Exec=zekktris-desktop %u
Icon=$ID
Terminal=false
Categories=Network;InstantMessaging;
StartupWMClass=$ID
MimeType=x-scheme-handler/zekktris;
ENTRY
  echo "the folder: $(du -sb "$app" | cut -f1) bytes, and the largest in it:"
  du -ab "$app" | sort -rn | sed -n '2,9p' | sed "s|$app/||"
}

pack() {
  local app=$1 packed=$2 work
  work=$(mktemp -d)
  trap "rm -rf '$work'" EXIT
  curl -fsSL --retry 3 -o "$work/tool" https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
  curl -fsSL --retry 3 -o "$work/start" https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
  sha256sum --check << SUMS
ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0  $work/tool
2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  $work/start
SUMS
  chmod +x "$work/tool"
  ARCH=x86_64 "$work/tool" --appimage-extract-and-run --no-appstream --runtime-file "$work/start" "$app" "$packed" > "$work/said" 2>&1 || { cat "$work/said"; exit 1; }
  echo "packed: $(stat -c %s "$packed") bytes"
}

"$@"
