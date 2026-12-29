#!/usr/bin/env python3
"""Replay published Martian Claude Code judgments, not raw PR threads or code.

Supply a local directory containing results/benchmark_data.json and
results/openai_gpt-5.2/evaluations.json flattened to their two basenames.
The dataset has no commit IDs: revision is a synthetic SHA-1 of the UTF-8
benchmark PR URL, not a Git object. Smoke selects the first five sorted URLs.
"""

import argparse
import hashlib
import json
import re
from pathlib import Path

UPSTREAM = "2fe7cc4fb993801774b1d39ab7066be6105692b7"
DATASET = "844a2e31e2047f567989cc4881b028aa78ea29856b12b1c88ea2bd9e1f4afd58"
EVALUATIONS = "5f32585498e362f5d1da45f8eacf2e678bb0044378ea47887744a9c729bc3ebb"
TOOL = "claude-code"
CATEGORIES = {"bug", "security", "concurrency", "data", "api", "perf",
              "test_gap", "doc_defect", "style", "speculative"}


def load_pinned(path, size, digest):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"expected regular file: {path.name}")
    with path.open("rb") as source:
        data = source.read(size + 1)
    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"pin mismatch: {path.name}")
    return json.loads(data)


def convert_case(url, entry, result):
    review, = [r for r in entry["reviews"] if r["tool"] == TOOL]
    # The nested PR URL is the tool-specific mirror, not the benchmark key.
    if (result["skipped"] or result["errors"] or result["errors_count"] or
            any(result[k] != review[k] for k in ("tool", "pr_url", "repo_name"))):
        raise ValueError("missing or inconsistent recorded judgment")

    gold = []
    ids = {}
    for i, item in enumerate(entry["golden_comments"], 1):
        category = item["category"]
        if category not in CATEGORIES or item["comment"] in ids:
            raise ValueError("invalid golden comment")
        ids[item["comment"]] = f"g{i}"
        gold.append({"id": f"g{i}", "category": category, "critical": item["severity"] == "Critical"})

    tp, fp, fn = (result[k] for k in ("true_positives", "false_positives", "false_negatives"))
    expected = {(g["comment"], g["category"], g["severity"]) for g in entry["golden_comments"]}
    judged = {(g["golden_comment"], g["category"], g["severity"]) for g in tp + fn}
    if (judged != expected or len(tp) + len(fn) != len(gold) or
            (len(tp), len(fp), len(fn), len(gold)) !=
            (result["tp"], result["fp"], result["fn"], result["total_golden"])):
        raise ValueError("judged gold or counts differ from benchmark")

    # Only best matches per gold and unmatched candidates survive publication.
    # Keep multiple gold IDs for one candidate; do not invent discarded siblings.
    matches = {}
    for item in tp:
        matches.setdefault(item["matched_candidate"], []).append(ids[item["golden_comment"]])
    for item in fp:
        if item["candidate"] in matches:
            raise ValueError("duplicate or conflicting false positive")
        matches[item["candidate"]] = []
    if len(matches) > result["total_candidates"] or any(not t.strip() or len(t) > 32768 for t in matches):
        raise ValueError("invalid recorded candidates")
    issues = [{"id": f"i{i}", "text": text, "matches": links}
              for i, (text, links) in enumerate(matches.items(), 1)]
    case_id = url.split("/", 3)[3]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}", case_id):
        raise ValueError("invalid benchmark PR identifier")
    return {"id": case_id, "revision": hashlib.sha1(url.encode("utf-8")).hexdigest(),
            "review": list(matches), "gold": gold, "issues": issues}


def replay(directory, smoke):
    benchmark = load_pinned(directory / "benchmark_data.json", 27_788_342, DATASET)
    evaluations = load_pinned(directory / "evaluations.json", 7_792_689, EVALUATIONS)
    if benchmark.keys() != evaluations.keys() or len(benchmark) != 50:
        raise ValueError("inconsistent PR set")
    results = {url: evaluations[url][TOOL] for url in sorted(benchmark)}
    cases = [convert_case(url, benchmark[url], result) for url, result in results.items()]
    totals = tuple(sum(r[key] for r in results.values())
                   for key in ("total_golden", "total_candidates", "tp", "fp", "fn"))
    if totals != (173, 174, 71, 97, 102) or sum(len(c["issues"]) for c in cases) != 166:
        raise ValueError("unexpected published totals")
    return {
        "suite": "martian", "mode": "smoke" if smoke else "full", "origin": "replay",
        "dataset": DATASET, "engine": "openai_gpt-5.2", "environment": f"martian@{UPSTREAM}",
        "reviewer": {"version": "claude-code-run-20260310", "model": "unreported",
                     "prompt": "unreported", "retrieval": "unreported", "tools": TOOL,
                     "change": "unreported"},
        "cases": cases[:5] if smoke else cases,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--smoke", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps(replay(args.directory, args.smoke), separators=(",", ":")))
    except (OSError, ValueError) as error:
        parser.error(str(error))
