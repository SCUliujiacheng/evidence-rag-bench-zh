"""Keep reports complete and allow baseline files that must never be overwritten."""

import os
from pathlib import Path
from tempfile import NamedTemporaryFile


def write_report(path: Path, content: str, *, replace: bool = False) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    # Stage beside the destination so readers never see a half-written JSON file.
    temporary = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as stream:
            temporary = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(temporary, path)
        elif os.name == "nt":
            # On Windows rename fails when the destination already exists.
            os.rename(temporary, path)
        else:
            os.link(temporary, path)
        return path
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
