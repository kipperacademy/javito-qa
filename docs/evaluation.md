# Evaluation protocol

Two independent scores, each compared with Javito Sentinela's own history. No composite score or Kipper-specific benchmark in this phase.

Phase 6 reviews are manual. [Phase 8](review-roadmap.md#phase-8-github-automation) targets every landing PR, with relevant QA subject to separate authorization. Before enabling comments, inspect paired private reviews for false positives, missed regressions, coverage gaps and cost. A Phase 6 `--compare` run measures the selected modes; it does not score accuracy.

Benchmark runs evaluate the **reviewer version**, not a landing change. Run a smoke subset on reviewer changes and both full suites for release candidates. Do not rerun unchanged benchmark configurations just because another landing PR arrived. Track evaluation spend separately.

## Phase 5: score supplied reviews

No reviewer, model, GitHub, Vercel or landing checkout is involved. This is an offline **scoring** pipeline, not a new judge, code execution service or reproduction of the paper. Supply reviews **and** their independent judgments/check results. The CLI never infers a match from word overlap and never runs supplied code. The two published replays below are calibration examples, not measurements of Javito.

```sh
npm run evaluate -- score test/fixtures/martian.json  # no DB, Core F1 0.5
# Optional synthetic executable c-CRAB control (local Docker only)
umask 077
work=$(mktemp -d)
node scripts/crab-control.ts > "$work/control.json" &&
  npm run evaluate -- score "$work/control.json"    # 1/4
```

The control requires cached `node@sha256:7af03b14a13c8cdd38e45058fd957bf00a72bbe17feac43b1c15a689c029c732` (Node 22 slim). It never pulls. Three ephemeral non-root containers run a synthetic original, human fix and partial candidate fix with no mounts or network. Both checks fail before and pass with the human fix; the partial fix passes only the behavioral check. An empty review leaves both failing. This verifies the scoring boundary, **not** the released repositories' build environments.

### Replay both releases

Use Python 3.10+ (standard library). The converters read only the named local files, verify the pinned bytes, and never execute or extract the upstream projects. To prepare the inputs, obtain the following public Git objects in a private temporary directory. This optional download requires network access; the scorers do not. No credentials, checkout or install required.

```sh
set -eu
umask 077
work=$(mktemp -d)
mart=2fe7cc4fb993801774b1d39ab7066be6105692b7
crab=856dfa3102b8996d168c4f195217b7603e1d1bc6
git init -q "$work/mart"
git -C "$work/mart" fetch -q --depth=1 https://github.com/withmartian/code-review-benchmark.git "$mart"
git -C "$work/mart" show "$mart:offline/results/benchmark_data.json" > "$work/benchmark_data.json"
git -C "$work/mart" show "$mart:offline/results/openai_gpt-5.2/evaluations.json" > "$work/evaluations.json"
git init -q "$work/crab"
git -C "$work/crab" fetch -q --depth=1 https://github.com/c-CRAB-Benchmark/dataset.git "$crab"
git -C "$work/crab" show "$crab:results_pipeline_funnel/stage4_agent_resolved.jsonl" > "$work/stage4"
for f in agent_resolution_combined testgen_combined reviews_combined results_eval_codex; do
  git -C "$work/crab" show "$crab:raw_results_compressed/$f.zip" > "$work/$f.zip"
done
for suite in martian crab; do
  python3 "scripts/replay_$suite.py" "$work" > "$work/$suite.json"
  npm run --silent evaluate -- score "$work/$suite.json"
done
```

Add `--smoke` to either Python command for its fixed subset. Run `EVALUATION_INPUTS="$work" node --test test/evaluation.replay.ts` to verify both converters and published totals offline with those cached files. The full Martian replay uses the Claude Code judgments recorded by GPT-5.2. Expect 50 PRs, 173 golden comments, 158 Core, 65 TP, 97 FP, 93 FN, 7 critical misses, **0.40625** micro F1. See the [pinned scorer](https://github.com/withmartian/code-review-benchmark/blob/2fe7cc4fb993801774b1d39ab7066be6105692b7/offline/analysis/score_profiles.py). The published best matches and unmatched issues retain 166 distinct per-case candidates out of 174; the adapter does not invent siblings. These records lack Git SHAs: revision is a synthetic URL hash, not a checkout target.

The [pinned c-CRAB replay](https://github.com/c-CRAB-Benchmark/dataset/tree/856dfa3102b8996d168c4f195217b7603e1d1bc6) uses recorded Codex reviews and Claude Code/Sonnet 4.6 fixes. Join Stage 4 comments to generated checks and resolved human feedback by text, checking indices against the test generator, not renumbered resolution indices. Verify explicit empty reviews from completed raw turns. Expect **47/234** across 184 PRs (20.1% rounded, paper Table 5). The archive labels comment types, not the paper's test kinds: these checks are `unclassified`, not an inferred behavioral/structural split. The aggregate uses per-instance records, not archive summary files.

### Bring a prepared run

See [a minimal Martian artifact](../test/fixtures/martian.json) and [the strict schema](../src/evaluation/input.ts). Use one regular UTF-8 JSON file ≤8 MiB, no unknown fields. IDs and version labels: 1–128 ASCII letters, digits or `._:@/-`, starting alphanumeric. Use opaque **nonsecret** IDs; they appear in reports. Supply only trusted, sanitized data. The database stores the entire normalized artifact including review text; never feed credentials, raw traces or personal data. Keep artifacts outside the repository.

- `suite`: `martian` or `crab`; `mode`: `smoke` or `full`; `origin`: `fixture`, `replay` or `internal`. Supply a 64-character lowercase hex dataset digest, versioned judge/fixer settings in `engine`, execution `environment` and reviewer `version`, `model`, `prompt`, `retrieval`, `tools`, `change`. Use a new reviewer version for every change; reuse it for repeats. For internal runs identify content by immutable versions/digests.
- `cases`: 1–2,000 unique IDs. Each has `id`, a 40-character lowercase hex `revision`, and `review` (finding strings, [] for none). Limit each nested array to 1,000 items and each nonblank text to 32,768 UTF-16 units.
- Martian: supply nonempty `gold` entries with unique ID, category and boolean critical flag. Supply independent split/deduplicated `issues` (unique ID, text, `matches` array of distinct gold IDs from that case). An empty review must have no issues; a nonempty review requires at least one judged issue. Each Core gold counts once. Only unmatched issues count as FP. Style and speculative matches are neutral. Zero denominators give zero as upstream.
- c-CRAB: supply nonempty `checks` with unique ID, `kind` (behavioral or structural; unclassified allowed only for replay) and `original`, `human`, `candidate` outcomes (`pass`, `fail`, `error`). Use null for every candidate on an empty review. Eligibility requires original fail and human pass using the same frozen fixer. Unknown eligibility, no eligible checks or missing/error eligible results produce an incomplete run (null score, exit 2). A null candidate on a nonempty eligible review means missing evidence. Never omit failed cases.
- Exit 0: completed score or approval; exit 1: invalid input/operation, no approval. Exit 2 on record saves an incomplete observation. Scores are fractions, deltas percentage points. CLI output omits finding text. Use `npm run --silent evaluate -- ...` for machine-readable stdout.

### Local history and roles

After `npm run db:migrate`, run `npm run evaluate -- record FILE` as operator. Inspect with `npm run evaluate -- show RUN_UUID`. The app role reads and appends but cannot approve. A trusted local admin may run **`npm run evaluate -- accept RUN_UUID`** after checking the artifact, dataset completeness, settings, reviewer identity and provenance. This command loads admin credentials from local configuration; protect the admin password and .env. Anyone with that file is a trusted admin. CLI labels are declarations, not authentication of external evidence.

Only the first complete internal full attempt per reviewer version and series may be approved. Acceptance re-scores immutable inputs and serializes decisions per suite. Each run stores the scoring profile (`metric`). If the installed scorer changes, use the named original profile to inspect historical runs. A later approval **in the same series** makes outstanding candidates stale; evaluate the next version against the new baseline. A newly missed critical issue blocks approval; inspect before revising the reviewer. A drop >3 pp against either reference flags investigation, not an automatic decision. No auto-promotion. `show` preserves the comparison at record time. No accepted history gives sample 0 and null comparisons.

Series bind suite, protocol, mode, origin, dataset, environment, judge/fixer and ordered case, revision, gold or check/eligibility identities. Changes start a new series. Before recording a different candidate in a new series, rerun and accept the most recently approved reviewer for that suite with all six `reviewer` fields unchanged. The new series starts its own window. An approval under judge B does not replace the baseline for existing judge A or invalidate A’s pending runs: those scores are not comparable. If you later approve a pending A run, that reviewer becomes the calibration seed for future new series in this suite. Do not approve runs on retired protocols. Never call a smoke subset a full dataset. The CLI cannot prove the completeness of a privately supplied manifest. Local scoring attempts accrue separately under evaluation with measured duration and $0 estimated API cost for offline scoring only. Upstream inference, generating fixes and Docker compute are not billed or estimated here.

## A. Martian offline — issue detection

Pin the [upstream dataset and scorer](https://github.com/withmartian/code-review-benchmark) and [methodology](https://github.com/withmartian/code-review-benchmark/blob/main/methodology/full.md). The inspected release contains 50 PRs and 173 golden comments before profile filtering.

1. Give the reviewer the case's source revision, patch and original description, never reference comments or later fixes.
2. Split multi-issue comments and deduplicate equivalent findings. Independently judge semantic alignment to golden issues using the pinned rubric.
3. Report **Core F1** (beta = 1), precision, recall, critical misses and unmatched findings. Preserve upstream weighting and aggregation. Audit disputed matches rather than silently editing labels.

Use a pinned OpenAI judge for the initial internal series. Label differences from the upstream multi-judge configuration. Developer action on live PRs is a separate future signal, not offline recall.

## B. c-CRAB — actionable feedback

Pin the [paper](https://arxiv.org/html/2603.23448v2) and [released pipeline](https://github.com/c-CRAB-Benchmark/dataset). The paper's final stage has 184 PR instances and 234 validated comments, not the entire 410-instance preprocessing set.

1. Run the released environments on an isolated Docker evaluation worker, separate from the landing sandbox. Never mount personal credentials or give the worker GitHub publishing access.
2. The paper uses Claude Code with Sonnet 4.6. For an OpenAI-only variant, freeze a revision agent and first revalidate cases: the original patch fails, and that agent can fix it given the original human feedback. Freeze the resulting eligible set and report exclusions before evaluating candidates.
3. Give the same revision agent the original patch and candidate review, without reference comments or hidden tests. Apply the resulting patch in isolation. Run held-out checks afterward. An empty review leaves the original patch unchanged.
4. Report **aggregate validated test pass rate** (passed checks divided by all eligible checks), with behavioral and structural breakdowns. Keep the eligible denominator fixed. Infrastructure failures make a run incomplete, not a smaller valid sample.

Label the result an internal c-CRAB variant, not a reproduction of the paper's leaderboard.

## Regression policy

- Keep evaluation data out of the landing index. Each case sees only its own revision and authorized inputs. Disable GitHub writes and landing-specific rules for external repositories.
- Store raw per-case outputs, reviewer, model, prompt, retrieval and tool versions, dataset hash, scoring profile, judge/fixer settings, environment, cost and duration. Identify the change under test.
- For each score, compare the candidate to the mean of the previous **10 accepted, comparable full runs** and to the current approved reviewer on the same cases. Exclude the candidate, smoke runs, failed runs and cherry-picked retries. Show sample size during warm-up; no history means no moving comparison yet.
- Freeze the evaluation protocol within a series. A changed dataset, eligibility set, judge, fixer or scoring protocol starts a new series. Rerun the approved reviewer first.
- Initially investigate a drop greater than 3 percentage points in either score. Inspect paired case differences (`counts` reports candidate minus approved TP/FP/FN, even when case F1 is unchanged) and repeat under the same conditions to estimate variance. Hold reviewer promotion for a confirmed new critical miss. These decisions concern the reviewer, not whether a landing PR may merge.
