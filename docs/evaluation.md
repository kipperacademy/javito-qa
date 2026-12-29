# Evaluation protocol

Two independent scores, each compared with Javito Sentinela's own history. No composite score or Kipper-specific benchmark in this phase.

Every landing PR gets a review and relevant QA. Benchmark runs evaluate the **reviewer version**, not a landing change. Run a smoke subset on reviewer changes and both full suites for release candidates. Do not rerun unchanged benchmark configurations just because another landing PR arrived. Track evaluation spend separately.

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
- Initially investigate a drop greater than 3 percentage points in either score. Inspect paired case differences and repeat under the same conditions to estimate variance. Hold reviewer promotion for a confirmed new critical miss. These decisions concern the reviewer, not whether a landing PR may merge.
