"""Offline Codex replay from c-CRAB-Benchmark/dataset; no extraction or execution."""

import argparse
import hashlib
import io
import json
from pathlib import Path
from zipfile import ZipFile


RELEASE = "856dfa3102b8996d168c4f195217b7603e1d1bc6"
SHA256 = {
    "stage4": "12984d013921bbffb0542e4eafbc5dfede75760eed9953e1a7db82def6ef17d9",
    "agent_resolution_combined.zip": "a9cebe4dd5f06a1763f0a2315d217979931176ae054b1f91b7de1bfbbefcdfc7",
    "testgen_combined.zip": "c5300efc426abf2d7e0a67f09e878b48186bf68ba1bd4f66a031747437502a42",
    "reviews_combined.zip": "993dcbbd2cbff7bb79c1a2c59438926aec958363ca8e4d66992cece46dee5fdf",
    "results_eval_codex.zip": "3923858025052a19891c7cc509fd3c9fcc4811dde340b4bb6679e7368ffb8431",
}
FIXER = "claude-sonnet-4-6"
# Released comment types are NOT the paper's behavioral vs structural test labels.
SMOKE = {"ManimCommunity__manim-1140@ed7dc3d", "ManimCommunity__manim-509@1cbc24f",
         "microsoft__autogen-4044@e5bddfc"}


def verified(directory, name):
    try:
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise OSError()
        with path.open("rb") as source:
            data = source.read(16 * 1024 * 1024 + 1)
    except OSError:
        raise SystemExit(f"Cannot read pinned file: {name}") from None
    if hashlib.sha256(data).hexdigest() != SHA256[name]:
        raise SystemExit(f"SHA-256 mismatch: {name}")
    return data


def member(archive, name):
    with archive.open(name) as source:
        data = source.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise SystemExit("Oversized archive member")
    return data


def require(condition, case_id):
    if not condition:
        raise SystemExit(f"Inconsistent release records: {case_id}")


def findings(archive, prefix, record):
    # 20 parsed records say success=false. Only accept [] when the raw final
    # agent message explicitly reports no issues in a completed turn.
    events = [json.loads(line) for line in member(archive, prefix + "codex.txt").split(b"\n") if line]
    messages = [event["item"]["text"] for event in events if event["type"] == "item.completed"
                and event["item"]["type"] == "agent_message"]
    case_id = record["instance_id"]
    require(messages and events[-1]["type"] == "turn.completed", case_id)
    issues = json.loads(messages[-1])["issues"]
    require(isinstance(issues, list), case_id)
    review = [issue["description"] for issue in issues]
    parsed = record["tools"]["codex"]
    require(review == [item["description"] for item in parsed["findings"]]
            and len(review) == parsed["num_findings"] and (not review or parsed["success"]), case_id)
    return review


def verdict(evaluation, test):
    if evaluation is None:
        return "error"
    matches = [r for r in evaluation["results"] if r["comment_index"] == test["comment_index"]
               and r["comment_text"] == test["comment_text"]]
    if len(matches) != 1:
        return "error"
    result = matches[0]
    # The released runner explicitly records no edits as failure on the
    # unchanged, validated original, not an infrastructure failure.
    if (result["error"] == "Agent made no changes" and evaluation["agent_diff"] == ""
            and result["test_passed"] is False):
        return "fail"
    if result["error"] is not None or not isinstance(result["test_passed"], bool):
        return "error"
    return "pass" if result["test_passed"] else "fail"


def replay(row, agents, tests, reviews, evaluations):
    case_id = row["instance_id"]
    revision = row["commit_to_review"]["head_commit"]
    prefix = f"reviews_combined/codex/{case_id}/"

    def result(archive, path):
        record = json.loads(member(archive, path + "result.json"))
        require(record["instance_id"] == case_id and record["repo"] == row["repo"], case_id)
        return record

    record = result(reviews, prefix)
    require(record["head_commit"] == revision and record["base_commit"] == row["base_commit"], case_id)
    review = findings(reviews, prefix, record)
    agent = result(agents, f"agent_resolution_combined/{case_id}/")
    require(agent["agent"] == "claude-code" and agent["model"] == FIXER, case_id)
    generated = result(tests, f"testgen_combined/{case_id}/")["results"]
    path = f"results_eval_codex/{case_id}/"
    evaluation = None
    try:
        evaluations.getinfo(path + "result.json")
    except KeyError:
        require(not review, case_id)
    else:
        evaluation = result(evaluations, path)
        require(review and evaluation["tool"] == "codex" and evaluation["model"] == FIXER
                and evaluation["num_findings"] == len(review), case_id)

    checks = []
    for reference in row["reference_review_comments"]:
        text = reference["text"]
        # Resolution uses a filtered index (63 differ). Join on exact text,
        # then use the original testgen index AND text for the Codex result.
        human = [r for r in agent["results"] if r["comment_text"] == text
                 and r["file_path"] == reference["path"]]
        matches = [r for r in generated if r["comment_text"] == text]
        require(len(human) == len(matches) == 1, case_id)
        resolution, test = human[0], matches[0]
        index = test["comment_index"]
        require(agent["results"][resolution["comment_index"]] == resolution and resolution["resolved"]
                and resolution["test_passed"] is True and resolution["error"] is None, case_id)
        require(generated[index] == test and test["success"] and test["before_passed"] is False
                and test["after_passed"] is True, case_id)
        checks.append({"id": f"{case_id}:{index}", "kind": "unclassified",
                       "original": "fail", "human": "pass",
                       "candidate": verdict(evaluation, test) if review else None})
    return {"id": case_id, "revision": revision, "review": review, "checks": checks}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--smoke", action="store_true")
    args = parser.parse_args()
    stage = verified(args.directory, "stage4")

    def archive(name):
        return ZipFile(io.BytesIO(verified(args.directory, name + ".zip")))

    with archive("agent_resolution_combined") as agents, archive("testgen_combined") as tests, \
            archive("reviews_combined") as reviews, archive("results_eval_codex") as evaluations:
        rows = [json.loads(line) for line in stage.splitlines()]
        require(len(rows) == len({r["instance_id"] for r in rows}) == 184
                and sum(len(r["reference_review_comments"]) for r in rows) == 234, "stage4")
        cases = [replay(r, agents, tests, reviews, evaluations) for r in rows
                 if not args.smoke or r["instance_id"] in SMOKE]
    print(json.dumps({
        "suite": "crab", "mode": "smoke" if args.smoke else "full", "origin": "replay",
        "dataset": SHA256["stage4"], "engine": "claude-code/" + FIXER,
        "environment": "crab-release/" + RELEASE,
        "reviewer": {"version": "codex/" + RELEASE, "model": "codex-unspecified",
                     "prompt": "codex/" + RELEASE, "retrieval": "upstream-unspecified",
                     "tools": "codex/" + RELEASE, "change": RELEASE},
        "cases": cases,
    }))


if __name__ == "__main__":
    main()
