#!/bin/sh
set -eu
repo=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
exec "$repo/.venv/bin/python" -I "$repo/src-tauri/packaging/runtime.py"
