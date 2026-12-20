"""Paired comparisons must preserve evidence labels and split identity."""

import json
from pathlib import Path

import pytest

from evidence_rag_bench.config import get_settings
from evidence_rag_bench.evaluation import runner
from evidence_rag_bench.evaluation.compare import compare_reports, main
from evidence_rag_bench.evaluation.runner import run_grounded_split, run_split

ROOT = Path(__file__).parents[2]


@pytest.fixture(scope="module")
def retrieval(tmp_path_factory):
    report, _ = run_split(
        ROOT, "test", 3, profile_id="zh-v1", artifacts_dir=tmp_path_factory.mktemp("reports")
    )
    return report.model_dump()


def test_reordered_traces_and_multi_gold_tradeoff(retrieval):
    baseline = json.loads(json.dumps(retrieval))
    candidate = json.loads(json.dumps(retrieval))
    a, b = "flagembedding-readme-zh:0009", "flagembedding-readme-zh:0021"
    baseline["case_results"][1]["retrieved_chunk_ids"] = [a, "x", "y"]
    candidate["case_results"][1]["retrieved_chunk_ids"] = ["x", b, a]
    candidate["case_results"].reverse()
    result = compare_reports(baseline, candidate, ROOT)

    assert result["counts"] == {
        "improved": 0,
        "regressed": 0,
        "mixed": 1,
        "unchanged": 5,
        "unscored": 3,
    }
    row = next(r for r in result["cases"] if r["case_id"] == "zh-test-002")
    assert row["outcome"] == "mixed"
    assert row["deltas"]["recall_at_3"] == 0.5
    assert row["deltas"]["mrr_at_3"] == -0.5
    assert row["gold_chunk_ids"] == [a, b]


@pytest.mark.parametrize("key", ["profile", "split", "chunk_size", "indexed_corpus_sha256", "k"])
def test_incompatible_inputs_rejected(retrieval, key):
    other = {**retrieval, "metadata": {**retrieval["metadata"], key: "different"}}
    with pytest.raises(ValueError, match=key):
        compare_reports(retrieval, other, ROOT)


def test_rejects_stale_labels_even_when_both_reports_agree(retrieval):
    other = {**retrieval, "metadata": {**retrieval["metadata"], "cases_sha256": "stale"}}
    with pytest.raises(ValueError, match="cases_sha256"):
        compare_reports(other, other, ROOT)


@pytest.mark.parametrize("change", ["missing", "duplicate", "duplicate_chunk"])
def test_trace_integrity(retrieval, change):
    other = json.loads(json.dumps(retrieval))
    rows = other["case_results"]
    if change == "missing":
        rows.pop()
    elif change == "duplicate":
        rows.append(rows[0])
    else:
        rows[0]["retrieved_chunk_ids"] = ["x", "x"]
    with pytest.raises(ValueError, match="case_id|chunk"):
        compare_reports(retrieval, other, ROOT)


def test_grounded_decisions_and_citations(retrieval, tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "get_settings", lambda root: get_settings(root, tmp_path))
    report, _ = run_grounded_split(ROOT, "test", 3, threshold=0.1, profile_id="zh-v1")
    assert report.metadata["threshold_source"] == "explicit_or_default"
    baseline, candidate = report.model_dump(), report.model_dump()
    with pytest.raises(ValueError, match="mode"):
        compare_reports(retrieval, candidate, ROOT)
    gold = "flagembedding-readme-zh:0012"
    baseline["case_results"][0].update(status="answer", evidence_ids=[gold], citation_ids=[gold])
    candidate["case_results"][0].update(status="answer", evidence_ids=["x"], citation_ids=["x"])
    baseline["case_results"][-1].update(status="answer", evidence_ids=["x"], citation_ids=["x"])
    candidate["case_results"][-1].update(status="abstain", evidence_ids=[], citation_ids=[])
    candidate["case_results"][1]["latency_ms"] += 100
    result = compare_reports(baseline, candidate, ROOT)
    assert result["counts"]["improved"] == result["counts"]["regressed"] == 1
    assert result["counts"]["unchanged"] == 7
    assert result["cases"][0]["deltas"]["gold_citations"] == -1
    assert result["cases"][-1]["deltas"]["correct_decision"] == 1


def test_grounding_rejects_inconsistent_traces(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "get_settings", lambda root: get_settings(root, tmp_path))
    report, _ = run_grounded_split(ROOT, "test", 3, profile_id="zh-v1")
    malformed = report.model_dump()
    malformed["case_results"][0].update(status="answer", citation_ids=[])
    with pytest.raises(ValueError, match="inconsistent"):
        compare_reports(report.model_dump(), malformed, ROOT)


def test_cli_can_gate_a_regression_and_refuses_overwriting_inputs(
    retrieval, tmp_path, capsys, monkeypatch
):
    monkeypatch.chdir(ROOT)
    before = tmp_path / "before.json"
    after = tmp_path / "after.json"
    out = tmp_path / "diff.json"
    baseline = json.loads(json.dumps(retrieval))
    baseline["case_results"][0]["retrieved_chunk_ids"] = ["flagembedding-readme-zh:0012"]
    before.write_text(json.dumps(baseline), encoding="utf-8")
    baseline["case_results"][0]["retrieved_chunk_ids"] = []
    after.write_text(json.dumps(baseline), encoding="utf-8")

    args = [str(before), str(after)]
    assert main([*args, "--output", str(out), "--fail-on-regression"]) == 1
    assert "zh-test-001" in capsys.readouterr().out
    assert json.loads(out.read_text(encoding="utf-8"))["counts"]["regressed"] == 1
    assert main([str(after), str(after), "--fail-on-regression"]) == 0
    with pytest.raises(SystemExit) as error:
        main([*args, "--output", str(before)])
    assert error.value.code == 2
    assert json.loads(before.read_text(encoding="utf-8"))["case_results"][0]["retrieved_chunk_ids"]
