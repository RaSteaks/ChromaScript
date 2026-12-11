#!/bin/bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
build="$repo/build"
# Use the same Cargo working directory as the Tauri build, including its target-dir configuration.
cd "$repo/src-tauri"
target_dir=$(cargo metadata --locked --no-deps --format-version 1 | "$repo/.venv/bin/python" -I -c 'import json, sys; print(json.load(sys.stdin)["target_directory"])')
bundle="$target_dir/aarch64-apple-darwin/release/bundle/macos/ChromaScript.app"
version=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$bundle/Contents/Info.plist")
stage=$(mktemp -d "$build/app-bundle.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/image"
app="$stage/image/ChromaScript.app"
ditto --norsrc "$bundle" "$app"
# ditto preserves relative Python/npm symlinks and executable modes across bundle relocation.
ditto --norsrc "$build/runtime" "$app/Contents/Resources/runtime"
ln -s /Applications "$stage/image/Applications"
dmg="ChromaScript_${version}_aarch64.dmg"
hdiutil create -quiet -volname ChromaScript -fs HFS+ -format UDZO -srcfolder "$stage/image" "$stage/$dmg"
hdiutil verify -quiet "$stage/$dmg"
if [[ -d "$build/ChromaScript.app" ]]; then mv "$build/ChromaScript.app" "$stage/previous.app"; fi
mv "$app" "$build/ChromaScript.app"
mv -f "$stage/$dmg" "$build/$dmg"
du -sh "$build/ChromaScript.app" "$build/$dmg"
