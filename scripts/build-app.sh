#!/bin/bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
build="$repo/build"
cd "$repo/frontend"
node -e 'if (!require("./package.json").scripts["build:shell"]) { console.error("缺少 frontend 的 build:shell 脚本，无法打包桌面启动页。"); process.exit(1) }'
npm run build
npm run build:shell
test -s dist-shell/shell.html || { echo "未生成 frontend/dist-shell/shell.html" >&2; exit 1; }
"$repo/scripts/build-runtime.sh"

cd "$repo/src-tauri"
if command -v cargo-tauri >/dev/null && cargo tauri --version | grep -Eq ' 2\.'; then
    cli=(cargo tauri)
elif [[ -x "$build/tauri-cli/node_modules/.bin/tauri" ]] && "$build/tauri-cli/node_modules/.bin/tauri" --version | grep -Eq ' 2\.'; then
    cli=("$build/tauri-cli/node_modules/.bin/tauri")
else
    echo "需要 Tauri CLI v2，请运行 cargo install tauri-cli --version '^2' --locked" >&2
    exit 1
fi
# Linker ad-hoc signatures on arm64 are required by macOS; use no signing identity or notary credentials.
unset APPLE_SIGNING_IDENTITY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_ISSUER APPLE_API_KEY APPLE_API_KEY_PATH
"${cli[@]}" build --target aarch64-apple-darwin --bundles app --no-sign --no-binary-patching -- --locked
exec "$repo/src-tauri/packaging/bundle.sh"
