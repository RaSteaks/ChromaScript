"""Read the desktop shell's configuration without moving or creating user data."""

import os
import sys
from pathlib import Path

from pydantic import BaseModel, Field, ValidationError, field_validator

from .tools import source_checkout


class DesktopConfig(BaseModel):
    # The shell owns writes and may add fields. Python only needs the v1 fields.
    version: int = Field(strict=True, ge=1, le=1)
    workspace: Path
    port: int | None = Field(default=None, strict=True, ge=1024, le=65535)

    @field_validator("workspace")
    @classmethod
    def absolute_workspace(cls, path: Path) -> Path:
        if not path.is_absolute():
            raise ValueError("workspace must be absolute")
        return path.resolve()


def _app_directory() -> Path:
    return Path.home() / "Library" / "Application Support" / "ChromaScript"


def read_config() -> DesktopConfig | None:
    override = os.environ.get("CHROMASCRIPT_CONFIG")
    path = Path(override) if override is not None else _app_directory() / "config.json"
    if not path.is_absolute():
        print("ChromaScript: ignoring invalid CHROMASCRIPT_CONFIG (absolute path required)", file=sys.stderr)
        return None
    try:
        return DesktopConfig.model_validate_json(path.read_bytes(), strict=True)
    except FileNotFoundError:
        return None
    except (OSError, ValidationError) as exc:
        # Do not print the file contents or rename it: recovery belongs to the shell.
        print(f"ChromaScript: ignoring invalid config {path} ({type(exc).__name__})", file=sys.stderr)
        return None


def resolve_workspace(directory: Path | None) -> Path:
    if directory is not None:
        return directory.expanduser().resolve()
    if value := os.environ.get("CHROMASCRIPT_WORKSPACE"):
        return Path(value).expanduser().resolve()
    if config := read_config():
        return config.workspace
    checkout = source_checkout()
    return ((checkout or _app_directory()) / "workspace").resolve()
