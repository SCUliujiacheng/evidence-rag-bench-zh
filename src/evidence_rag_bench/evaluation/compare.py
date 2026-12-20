"""Compare aligned retrieval or grounding traces without rebuilding an index."""

import argparse
import json
from pathlib import Path

from pydantic import TypeAdapter

from evidence_rag_bench.config import get_settings
from evidence_rag_bench.evaluation.cases import EvaluationCase, cases_sha256, load_cases
from evidence_rag_bench.evaluation.metrics import retrieval_metrics
from evidence_rag_bench.evaluation.runner import (
    BenchmarkReport,
    CaseResult,
    GroundedBenchmarkReport,
    GroundedCaseResult,
)
from evidence_rag_bench.profiles import get_profile

Report = BenchmarkReport | GroundedBenchmarkReport
Trace = CaseResult | GroundedCaseResult
REPORT = TypeAdapter(Report)
INPUT_KEYS = (
    "profile",
    "split",
    "case_filename",
    "cases_sha256",
    "corpus_manifest_sha256",
    "indexed_corpus_sha256",
    "chunking_mode",
    "chunk_size",
    "chunk_overlap",
    "tokenizer",
)
LOWER_IS_BETTER = {"unsupported_citations", "invalid_citations"}


def _aligned_cases(before: Report, after: Report, root: Path) -> tuple[list[EvaluationCase], int]:
    if type(before) is not type(after):
        raise ValueError("mode mismatch: compare two retrieval or two grounded reports")
    meta = before.metadata
    depth = "k" if isinstance(before, BenchmarkReport) else "top_k"
    for key in (*INPUT_KEYS, depth):
        if not meta.get(key) or not after.metadata.get(key):
            raise ValueError(f"missing {key}: regenerate both reports with the current runner")
        if meta[key] != after.metadata[key]:
            raise ValueError(f"incompatible {key}: {meta[key]} vs {after.metadata[key]}")
    k = int(meta[depth])
    if k < 1:
        raise ValueError("k must be positive")
    profile = get_profile(meta["profile"])
    split = meta["split"]
    filename = profile.dev_case_filename if split == "dev" else profile.test_case_filename
    if split not in {"dev", "test"} or meta["case_filename"] != filename:
        raise ValueError("unexpected case_filename or split")
    cases = [
        case for case in load_cases(get_settings(root).eval_dir / filename) if case.split == split
    ]
    if not cases or cases_sha256(cases) != meta["cases_sha256"]:
        raise ValueError("cases_sha256 differs from the local evaluation labels")
    return cases, k


def _index(report: Report, ids: set[str]) -> dict[str, Trace]:
    traces = {item.case_id: item for item in report.case_results}
    if len(traces) != len(report.case_results) or traces.keys() != ids:
        raise ValueError("missing, unexpected or duplicate case_id")
    return traces


def _scores(case: EvaluationCase, trace: Trace, k: int) -> dict[str, float]:
    chunks = trace.retrieved_chunk_ids if isinstance(trace, CaseResult) else trace.evidence_ids
    if len(chunks) > k or len(set(chunks)) != len(chunks):
        raise ValueError(f"{case.case_id}: duplicate chunks or more than k results")
    if isinstance(trace, CaseResult):
        if not case.gold_chunk_ids:
            return {}
        return retrieval_metrics({case.case_id: chunks}, [case], k)

    citations = set(trace.citation_ids)
    if (
        trace.status not in {"abstain", "answer"}
        or (trace.status == "answer") != bool(citations)
        or len(citations) != len(trace.citation_ids)
    ):
        raise ValueError(f"{case.case_id}: inconsistent status or citations")
    gold = set(case.gold_chunk_ids)
    return {
        "correct_decision": int((trace.status == "answer") == bool(gold)),
        "gold_citations": len(citations & gold),
        "unsupported_citations": len(citations - gold),
        "invalid_citations": len(citations - set(chunks)),
    }


def _outcome(deltas: dict[str, float]) -> str:
    if not deltas:
        return "unscored"
    gains = [-diff if key in LOWER_IS_BETTER else diff for key, diff in deltas.items()]
    if min(gains) < 0:
        return "mixed" if max(gains) > 0 else "regressed"
    return "improved" if max(gains) > 0 else "unchanged"


def compare_reports(baseline: dict, candidate: dict, root: Path) -> dict:
    """Recompute per-case quality from paired traces and the matching labels."""

    before, after = REPORT.validate_python(baseline), REPORT.validate_python(candidate)
    cases, k = _aligned_cases(before, after, root)
    ids = {case.case_id for case in cases}
    left, right = _index(before, ids), _index(after, ids)
    counts = dict.fromkeys(("improved", "regressed", "mixed", "unchanged", "unscored"), 0)
    rows = []
    for case in cases:
        a, b = left[case.case_id], right[case.case_id]
        old, new = _scores(case, a, k), _scores(case, b, k)
        deltas = {key: new[key] - value for key, value in old.items()}
        outcome = _outcome(deltas)
        counts[outcome] += 1
        rows.append(
            {
                "case_id": case.case_id,
                "question": case.question,
                "answerability": case.answerability,
                "gold_chunk_ids": case.gold_chunk_ids,
                "outcome": outcome,
                "deltas": deltas,
                "baseline": {**a.model_dump(exclude={"case_id", "latency_ms"}), "scores": old},
                "candidate": {**b.model_dump(exclude={"case_id", "latency_ms"}), "scores": new},
            }
        )
    return {
        "mode": "retrieval" if isinstance(before, BenchmarkReport) else "grounded",
        "baseline": before.metadata,
        "candidate": after.metadata,
        "counts": counts,
        "cases": rows,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="逐题对比两份检索或引用与拒答报告。")
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("--output", type=Path, help="保存完整对比 JSON，请提供新文件路径")
    parser.add_argument(
        "--fail-on-regression", action="store_true", help="任一计分项下降时返回退出码 1"
    )
    args = parser.parse_args(argv)
    try:
        diff = compare_reports(
            json.loads(args.baseline.read_text(encoding="utf-8")),
            json.loads(args.candidate.read_text(encoding="utf-8")),
            Path.cwd(),
        )
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            with args.output.open("x", encoding="utf-8") as stream:
                json.dump(diff, stream, ensure_ascii=False, indent=2)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))

    counts = diff["counts"]
    print("  ".join(f"{key}={count}" for key, count in counts.items()))
    for row in diff["cases"]:
        if row["outcome"] in {"regressed", "mixed", "improved"}:
            changes = [f"{key}={value:+.4f}" for key, value in row["deltas"].items() if value]
            print(row["case_id"], row["outcome"], *changes)
    return int(args.fail_on_regression and bool(counts["regressed"] or counts["mixed"]))


if __name__ == "__main__":
    raise SystemExit(main())
