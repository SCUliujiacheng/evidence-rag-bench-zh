"""Opt-in provisioning of local browser readers. Never run by a search request."""

import argparse
import base64
import hashlib
import io
import re
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# npm archives are pinned by both version and the full dist.integrity digest.
LIBRARIES = (
    (
        "https://registry.npmjs.org/@zip.js/zip.js/-/zip.js-2.28.0.tgz",
        "yqKlftN+fOTLFoxJSHQaJ5PuZSq24insaQQOStErUUHvmkeNnCdHQVYWppfch9HHCFIOjmim8E16O6uMuuqKkw==",
        {"dist/zip-core.min.js": "zip-core.min.js", "LICENSE": "zip-LICENSE"},
    ),
    (
        "https://registry.npmjs.org/pdfjs-dist/-/pdfjs-dist-6.5.438.tgz",
        "vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA==",
        {
            "build/pdf.min.mjs": "pdf.min.mjs",
            "build/pdf.worker.min.mjs": "pdf.worker.min.mjs",
            "LICENSE": "pdf-LICENSE",
            "cmaps/LICENSE": "cmaps/LICENSE",
            "standard_fonts/LICENSE_FOXIT": "standard_fonts/LICENSE_FOXIT",
            "standard_fonts/LICENSE_LIBERATION": "standard_fonts/LICENSE_LIBERATION",
        },
    ),
)


def verify(content: bytes, expected: str) -> None:
    if hashlib.sha512(content).digest() != base64.b64decode(expected, validate=True):
        raise ValueError("Reader archive does not match pinned SHA-512")


def prepare(target: Path, archives: Path | None = None) -> None:
    """Copy specific assets only, without installing or executing npm packages."""
    assets = {}
    for url, integrity, files in LIBRARIES:
        name = url.rsplit("/", 1)[-1].replace("zip.js-2.", "zip.js-zip.js-2.")
        with (
            urllib.request.urlopen(url, timeout=45)
            if archives is None
            else (archives / name).open("rb")
        ) as src:
            content = src.read(16 * 1024 * 1024)
        verify(content, integrity)
        with tarfile.open(fileobj=io.BytesIO(content), mode="r:gz") as archive:
            for entry in archive:
                rel = entry.name.removeprefix("package/")
                asset = files.get(rel)
                if "cmaps/LICENSE" in files and re.fullmatch(
                    r"(?:cmaps/[\w.-]+\.bcmap|standard_fonts/[\w.-]+\.(?:ttf|pfb))", rel
                ):
                    asset = rel
                if asset is not None and entry.isfile():
                    assets[asset] = archive.extractfile(entry).read()
        if not all(assets.get(filename) for filename in files.values()):
            raise ValueError("Missing reader assets")
    for key, data in assets.items():
        path = target / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--archives",
        type=Path,
        help="Read the pinned npm tarballs from this folder instead of downloading them",
    )
    args = parser.parse_args()
    directory = ROOT / "build" / "readers"
    prepare(directory, args.archives)
    print(directory)
