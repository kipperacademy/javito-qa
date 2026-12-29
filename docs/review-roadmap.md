# Review roadmap: Phases 7–9

[Current commands](../README.md#private-shadow-review) · [Architecture](architecture.md) · [Phase 6 protocol](review.md)

The first goal is to answer “What should I fix on this branch?” without opening a PR. GitHub automation uses the same reviewer, but only an authorized event can lead to a public comment.

| Phase | Trigger | Input | Delivery |
|---|---|---|---|
| 6 · Manual path available | `npm run review` | PR number and two local commit SHAs | Private JSON, one run per mode |
| 7 · Implemented | `sentinela review` | Local commits, with optional indexed context and live Sandbox QA; no PR required | Terminal, actions, Markdown or JSON |
| 8 · Planned | Signed GitHub App event | Landing PR, including drafts and new heads | Private first; verified comments after rollout approval |
| 9 · Planned | `sentinela review` | Staged changes, working tree or PR number | Same private formats as Phase 7 |

## Phase 6 baseline

Commit `9d8c674` added manual reviews, offline scoring and Sandbox QA fixes. It did not add GitHub automation. Its [integration test](../test/review.integration.ts) uses a mocked Gateway to check the three modes, verification, reuse and failure recovery. Live calibration still requires approval.

| Existing behavior | Implication for the next phase |
|---|---|
| [Command](../src/review/command.ts) parses a positive PR number and full SHAs, handles signals, assembles comparisons and sets exit codes. | Move orchestration and coverage classification into the service. Leave arguments, credentials, signals and process I/O with the caller. |
| [Material preparation](../src/review/material.ts) resolves the merge base, prepares one patch and shares retrieval across modes. The fingerprint includes the PR via `scope`. | Make the PR optional for committed changes. Preserve existing PR fingerprints and keep presentation out of the cache key. |
| [Browser evidence](../src/review/browser.ts) checks the PR, target, merge base, head and replay consistency. | Preserve PR checks. Add a distinct local evidence schema tied to the repository and pinned commits. Never substitute one scope for the other. |
| [Protocol](../src/review/protocol.ts) and [runner](../src/review/run.ts) verify proposals, map anchors to changed lines and record attempts. | Render `remedy` directly. A new format needs no new prompt or model call. |
| [Migration 011](../db/migrations/011_shadow.sql) stores private jobs and results. A session lock and a committed reservation guard paid calls. | Preserve recovery by run UUID, including failed and interrupted attempts. Reuse is not permission to publish. |

## Phase 7: Shared engine and local CLI

Deliver all three review modes for committed changes without a PR, GitHub credentials or a webhook. Browser mode must be able to run QA and return verified fixes in one invocation. See [local installation and recovery](../README.md#local-commit-reviews).

```sh
sentinela review                                      # local diff preflight
sentinela review --base origin/main --head HEAD --mode browser  # inspect scope and QA plan

# After inspecting and approving the inputs and costs for the chosen mode:
sentinela review --mode diff --live
sentinela review --mode context --live
sentinela review --mode browser --live --allow-sandbox --format actions
sentinela review --mode browser --qa "$QA_REPORT" --live  # use matching evidence instead
sentinela review show "$RUN_UUID" --format markdown      # read a saved result offline
```

| Mode | Evidence for discovery and verification | External operations on a new live run |
|---|---|---|
| `diff` (default) | Eligible changed lines | AI Gateway only |
| `context` | Diff, affected flows and indexed citations | AI Gateway only |
| `browser` | Context plus validated desktop and mobile QA observations | AI Gateway and, only with `--allow-sandbox`, Vercel Sandbox |

`--live` authorizes inference, not Sandbox provisioning. A live browser request requires exactly one of `--allow-sandbox` or `--qa FILE`. Reject missing or conflicting choices before either provider is called. Reject `--allow-sandbox` without `--live` or outside browser mode. A browser preflight needs neither credentials nor an evidence file.

### 1. Resolve committed changes

Extend [LandingGit](../src/index/git.ts), which already accepts exact SHAs and `origin/main`, to safely resolve `HEAD` and supported local branch names. Default to the **local** `origin/main` and `HEAD` of `~/kipperacademy-landing`, regardless of where the executable runs. Never fetch, check out a branch or include uncommitted edits. Explain missing refs, ambiguous merge bases and indexing failures before inference.

`--base` names the target tip. Pin target and head once, then compare their unique merge base to the head. Print all three SHAs and a replay command with exact pins so a later branch update cannot silently change an approved replay. Both `context` and `browser` require the indexed merge base and head. Automatically build missing local revisions, reusing unchanged files even on a new branch. Do this during preflight as well as live review. Never silently downgrade to diff or request embeddings. Preserve the Phase 6 `--context`, `--compare` and `--qa FILE` behavior for PR-labeled requests.

### 2. Extract the service and extend accounting

- Define `ReviewRequest` with request ID, origin, repository, resolved target, modes, optional validated evidence and execution policy. An adapter supplies authorization; untrusted input cannot grant it. Keep format and publication outside the request analyzed by the model.
- Extract `ReviewService` from the command loop. Return either preflight scopes or a `ReviewReport` with overall status, comparison rows and per-mode reports. Preserve run IDs, pins, verified findings, coverage, reuse, attempts and recovery instructions. A comparison can create several run IDs; a repeated request can reuse one.
- Append a migration. [Migration 002](../db/migrations/002_accounting.sql) requires a PR for review runs; [migration 004](../db/migrations/004_scoped_costs.sql) groups them by PR and head. Introduce an explicit local review scope with a required head and no PR. Update [accounting](../src/accounting.ts), the runner's direct reservation insert and `costs` together. Keep local totals out of PR and shared-expense totals. Never use a dummy PR or rewrite applied migrations.
- Keep the request ID separate from the analysis fingerprint. Version the new local scope and include repository, pins, mode, reviewer, policy and evidence. Changing output format must not change the analysis. Do not silently reuse a local run as an authenticated PR review. Preserve the latest attempt, even after failure; only explicit `--live --rerun` repeats paid work for identical inputs.

### 3. Run browser QA from the review service

1. **Prepare once.** Split [material preparation](../src/review/material.ts) into a shared patch, flow plan and retrieval step, then attach browser evidence before computing the final model fingerprint. Preflight shows pins, citations, selected and unsupported flows, transfer scope for head and possible base replay, and which operations can incur charges. Do not fabricate a completed QA result or final evidence fingerprint.
2. **Authorize and reserve.** Before provisioning, check eligible lines, the index, approved manifests and lockfile, transfer policy and both providers’ configuration. No reviewable changes means no paid work. Lock and reserve the QA run separately from inference, keyed by repository, pins, input digests, QA policy, toolchain and scenario versions. This prevents concurrent requests from provisioning twice before evidence exists.
3. **Exercise the head.** Adapt [the QA runner](../src/qa/run.ts) to accept a local scope instead of a mandatory PR number. Reuse the [Sandbox isolation rules](architecture.md#vercel-sandbox-qa). Run the existing build and test checks, then F01–F03 in desktop and mobile Chromium. A separate metered Gateway planning step uses the diff and optional `--diff-goal` to select an additional bounded browser journey. Capture it on both sides; report intent separately from regression. List other selected flows as `notRun`, never passed. Keep source execution off the host.
4. **Compare both sides.** After confirmed head cleanup, even on success, replay once in a fresh VM when equivalent merge-base inputs are available. Only a failed head invariant with a passing equivalent base on the same viewport supports a suspected regression. Infrastructure failures, unavailable comparisons and uncertain cleanup are inconclusive. Always attempt VM and snapshot cleanup, including on cancellation.
5. **Review the evidence.** Validate newly generated and supplied reports through the same [browser validator](../src/review/browser.ts). Bind local evidence to repository, target, merge base, head and QA configuration; reject mismatches before inference. Send only the compact, redacted observations alongside diff and context. Never send screenshots, raw logs or credentials. Run discovery and verify nonempty proposals against the same inputs. A browser failure alone is not a finding.
6. **Report and recover.** Return per-viewport results, replay status, gaps, cleanup status and verified fixes. Surface inconclusive coverage as partial, not a clean pass. Stop before inference on cancellation, invalid evidence or unconfirmed cleanup. Preserve private attempt IDs and recovery instructions. Link snapshot, head, replay and model attempts to the request without counting any charge twice.

Reuse matching completed QA before starting another Sandbox. If inference fails, allow `--qa FILE --live --rerun` in browser mode to retry inference without provisioning. Never retry interrupted or potentially billed QA automatically. Require explicit `--live --allow-sandbox --rerun` in browser mode for fresh QA on identical inputs, after checking prior cleanup and charges.

### 4. Render the same result for people and tools

Expose `sentinela` through the package's `bin` entry. Document local installation and resolve configuration from the trusted Sentinela workspace, never from the reviewed checkout. `show` must work from the local database without loading model credentials.

| `--format` | Output |
|---|---|
| `terminal` (new executable default) | Branch and pins, coverage, QA status, timing, cost if known, severity counts, findings and fixes |
| `actions` | One checklist item per verified remedy, with severity, side and location; keep coverage and recovery warnings visible |
| `markdown` | Private report with trigger, impact, evidence and remedy, grouped by mode |
| `json` | Machine-readable status, comparisons and reports; progress only on stderr |

Illustrative `actions` output for a partial review:

```text
Cobertura parcial · diff · QA não executado
- [ ] Alta · src/modules/analytics/shared-preference.ts:84 (head)
      Aguarde a confirmação do consentimento antes de enviar o evento.
```

Treat all text as untrusted data, never as shell instructions. Do not apply edits. Distinguish preflight, no eligible lines, failed inference and zero verified findings in every format. Keep the current `npm run review` JSON contract and [exit codes](review.md#model-and-persistence); exit status describes execution and coverage, not permission to merge.

### Phase 7 acceptance tests

Use synthetic Git history and mocked Gateway and Sandbox providers. Keep real transfers and paid validation opt-in.

- Exercise all three modes without a PR or GitHub credentials. Ignore dirty files. Preflight, missing prerequisites, invalid flags and empty patches make no paid calls. Diff and context never provision a Sandbox.
- Run browser mode end to end with one command. Assert desktop and mobile coverage, one equivalent replay on pass or failure, private per-step screenshots and a recorded extra journey when applicable, and a verified remedy with a changed-line anchor in `actions`. Check that unsupported flows and inconclusive QA stay visible.
- Reject stale, mismatched or cross-scope evidence. Test cancellation, failed cleanup, concurrent requests and recovery after a model failure. Reusing evidence or reformatting the same UUID must not create another Sandbox charge.
- Verify separate local costs, all four formats and compatibility with the Phase 6 [three-mode integration test](../test/review.integration.ts).

## Phase 8: GitHub automation

1. Verify webhook signatures, installation and repository. Persist deliveries before acknowledging them. Queue opened, reopened and updated PRs, including drafts. Deduplicate delivery IDs separately from analyses; unchanged revisions reuse compatible work.
2. A worker uses a restricted reader to resolve event pins and obtain missing objects without checking out PR code. Keep network access outside the local Git reader. Check current target and head, prioritize newer revisions and retain superseded charges. Use the Phase 7 service under trusted model and QA policies.
3. Start with private reports only. Inspect real evidence, false positives, missed regressions, coverage and costs against the [evaluation protocol](evaluation.md). Record an explicit rollout decision before enabling the publisher. CI retains release authority.
4. Isolate GitHub write access in the publisher. Recheck the open PR, target, head and changed-line anchors immediately before posting verified PT-BR findings. Skip stale or incomplete reviews. Track publication per PR revision and finding; reconcile uncertain writes before retrying. A CLI request cannot enqueue publication.

**Acceptance:** simulate invalid signatures, duplicate deliveries, worker restarts, a push during inference and an uncertain comment response. No duplicate charges or comments, no stale posts and no writes in shadow mode.

## Phase 9: Additional CLI targets

| Target | Comparison | Boundary |
|---|---|---|
| `--staged` | `HEAD` against the Git index | Ignore unstaged edits, including edits to a staged file. |
| `--working-tree` | `HEAD` against tracked working files | Include staged and unstaged changes; exclude untracked and ignored files by default. |
| `--pr 70` | Current PR merge base against head | Reuse the Phase 8 reader only. No webhook, queue, publisher or write token. |

Make these targets mutually exclusive. For uncommitted changes, freeze a private, bounded snapshot before analysis. Apply path, file-type and redaction rules, reject conflicts or changes during capture, and key reuse by snapshot kind, parent and content digest. Extend accounting to identify snapshots without pretending they are commits. Never mutate the index, refs or checkout. Reject evidence modes that cannot be bound to the snapshot. Clean up temporary material on success, error and cancellation.

For PR lookup, disclose the GitHub read even during preflight. Pin the retrieved revisions and flag a superseded result if the PR moves. `--live` still authorizes model use only.

**Acceptance:** test different staged and unstaged contents of one file, deletions, excluded secrets, snapshot invalidation and cleanup. Review a PR with read-only credentials while the webhook worker is offline. Confirm all three targets leave the checkout and GitHub unchanged.
