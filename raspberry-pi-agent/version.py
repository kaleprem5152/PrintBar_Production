"""Single source of truth for the PrintBar Pi release version (the VERSION file)."""
import os
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def get_version() -> str:
    """Return the contents of VERSION next to this file ("0.0.0-unknown" if unreadable)."""
    override = os.getenv("PRINTBAR_VERSION_OVERRIDE")
    if override:
        return override.strip()
    try:
        text = (_HERE / "VERSION").read_text(encoding="utf-8").strip()
        return text or "0.0.0-unknown"
    except OSError:
        return "0.0.0-unknown"


VERSION = get_version()

if __name__ == "__main__":
    print(VERSION)
