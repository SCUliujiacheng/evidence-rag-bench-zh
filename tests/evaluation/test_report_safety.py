import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from evidence_rag_bench.evaluation.compare import compare_reports
from evidence_rag_bench.evaluation.output import write_report
from evidence_rag_bench.evaluation.runner import run_grounded_split, run_split

ROOT = Path(__file__).parents[2]


def test_explicit_destinations_never_overwrite_a_baseline(tmp_path):
    target = tmp_path / "subdir" / "baseline.json"
    initial, path = run_split(ROOT, "test", 2, profile_id="zh-v1", output=target)
    assert path == target
    with pytest.raises(FileExistsError):
        run_grounded_split(ROOT, "test", 2, profile_id="zh-v1", output=target)
    assert json.loads(path.read_text("utf-8")) == initial.model_dump()
    assert list(path.parent.iterdir()) == [path]


def test_racing_writers_publish_one_complete_file(tmp_path):
    target = tmp_path / "results.json"

    def save(value):
        try:
            write_report(target, json.dumps([value] * 500))
            return value
        except FileExistsError:
            return None

    with ThreadPoolExecutor(max_workers=4) as pool:
        winners = [n for n in pool.map(save, range(8)) if n is not None]
    assert len(winners) == 1
    assert json.loads(target.read_text()) == winners * 500
    assert list(tmp_path.iterdir()) == [target]


def test_failed_replacement_leaves_previous_report_intact(tmp_path, monkeypatch):
    path = write_report(tmp_path / "report.json", "old")

    def interrupted(*args):
        raise OSError("disk error")

    monkeypatch.setattr("evidence_rag_bench.evaluation.output.os.fsync", interrupted)
    with pytest.raises(OSError, match="disk error"):
        write_report(path, "new", replace=True)
    assert path.read_text() == "old"
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize("threshold", [float("nan"), float("inf"), -float("inf")])
def test_nonfinite_thresholds_cannot_generate_a_report(threshold, tmp_path):
    path = tmp_path / "invalid.json"
    with pytest.raises(ValueError, match="finite"):
        run_grounded_split(ROOT, "test", 3, threshold=threshold, output=path)
    assert not path.exists()


def test_nonretrieved_gold_citation_does_not_get_credit(tmp_path):
    report, _ = run_grounded_split(ROOT, "test", 3, profile_id="zh-v1", output=tmp_path / "a.json")
    left, right = report.model_dump(), report.model_dump()
    gold = "flagembedding-readme-zh:0012"
    left["case_results"][0].update(status="answer", citation_ids=[gold], evidence_ids=[gold])
    right["case_results"][0].update(status="answer", citation_ids=[gold], evidence_ids=[])
    row = compare_reports(left, right, ROOT)["cases"][0]
    assert row["outcome"] == "regressed"
    assert row["deltas"]["invalid_citations"] == 1
    assert row["deltas"]["gold_citations"] == -1


def test_ignore_neither_unexpected_fields_nor_mixed_modes(tmp_path):
    report, _ = run_split(ROOT, "test", 3, profile_id="zh-v1", output=tmp_path / "a.json")
    left, right = report.model_dump(), report.model_dump()
    right["case_results"][0].update(status="abstain", citation_ids=[], evidence_ids=[])
    with pytest.raises(ValueError):
        compare_reports(left, right, ROOT)
