#!/bin/bash
# Reuse the installed environment; starting the app never downloads dependencies.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
workspace=""
serve_args=()
while [[ $# -gt 0 ]]; do
    case "$1" in
        --help|-h)
            echo "用法：./start.sh [--workspace 路径] [--port 8765] [--dev-browser-access] [--export-root 路径]"
            echo "工作区沿用 CLI 配置。开发时可显式开启浏览器访问，按 Ctrl+C 停止服务。"
            exit 0
            ;;
        --workspace|-w)
            if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then
                echo "$1 需要一个工作区路径。" >&2
                exit 2
            fi
            workspace="$2"
            shift 2
            ;;
        --workspace=*)
            workspace="${1#*=}"
            if [[ -z "$workspace" ]]; then
                echo "--workspace 需要一个工作区路径。" >&2
                exit 2
            fi
            shift
            ;;
        *)
            serve_args+=("$1")
            shift
            ;;
    esac
done

if [[ ! -x "$ROOT/.venv/bin/python" || ! -f "$ROOT/.venv/bin/chromascript" || ! -f "$ROOT/frontend/dist/index.html" ]]; then
    echo "安装不完整，请先运行 $ROOT/install.sh。" >&2
    exit 1
fi

# Preserve relative paths and let the CLI resolve omitted workspaces from its
# environment, desktop configuration or source checkout.
workspace_args=()
if [[ -n "$workspace" ]]; then
    workspace_args=(--workspace "$workspace")
fi
# Guard an empty array for macOS Bash 3.2, where nounset rejects a plain expansion.
exec "$ROOT/.venv/bin/python" -m chromascript.cli "${workspace_args[@]+"${workspace_args[@]}"}" serve "${serve_args[@]+"${serve_args[@]}"}"
