"""Reader provisioning and optional offline document boundary."""

import base64
import hashlib
import importlib
import io
import tarfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from evidence_rag_bench.api.app import create_app

ROOT = Path(__file__).resolve().parents[1]


def test_optional_readers_are_pinned_and_copied_by_allowlist(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    module = importlib.import_module("distribution.prepare_readers")
    source = tmp_path / "reader.tgz"
    with tarfile.open(source, mode="w:gz") as archive:
        for name in ("package/reader.js", "package/LICENSE", "package/not-shipped", "other"):
            data = name.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    expected = base64.b64encode(hashlib.sha512(source.read_bytes()).digest()).decode()
    files = {"reader.js": "reader.js", "LICENSE": "library-LICENSE"}
    monkeypatch.setattr(
        module, "LIBRARIES", [("https://invalid.local/reader.tgz", expected, files)]
    )
    target = tmp_path / "output"
    module.prepare(target, tmp_path)
    assert {entry.name for entry in target.iterdir()} == {"reader.js", "library-LICENSE"}
    assert (target / "reader.js").read_bytes() == b"package/reader.js"
    source.write_bytes(b"invalid")
    with pytest.raises(ValueError, match="SHA-512"):
        module.prepare(target, tmp_path)
    assert (target / "reader.js").read_bytes() == b"package/reader.js"


def test_only_reader_assets_are_served_and_uploads_are_not_routes(tmp_path):
    ui = tmp_path / "web"
    readers = ui / "readers"
    client = TestClient(create_app(ROOT, ui_dir=ui))
    assert not client.get("/readers/ready").json()["installed"]
    for name in (
        "zip-core.min.js",
        "pdf.min.mjs",
        "pdf.worker.min.mjs",
        "zip-LICENSE",
        "pdf-LICENSE",
        "cmaps/LICENSE",
        "cmaps/Adobe-GB1.bcmap",
        "standard_fonts/LICENSE_FOXIT",
        "standard_fonts/LICENSE_LIBERATION",
        "standard_fonts/FoxitFixed.pfb",
        "notes.txt",
        "other.mjs",
    ):
        path = readers / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fixture")
    assert client.get("/readers/ready").json()["installed"]
    script = client.get("/readers/pdf.worker.min.mjs")
    assert script.status_code == 200 and "application/javascript" in script.headers["content-type"]
    assert "connect-src 'self'" in script.headers["content-security-policy"]
    for name in ("cmaps/Adobe-GB1.bcmap", "standard_fonts/FoxitFixed.pfb"):
        assert client.get(f"/readers/{name}").content == b"fixture"
    for name in ("notes.txt", "other.mjs", "cmaps/LICENSE"):
        assert client.get(f"/readers/{name}").status_code == 404
    assert client.post("/readers/ready").status_code == 405
    assert client.post("/documents.js").status_code == 405
