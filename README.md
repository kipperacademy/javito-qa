# Javito Sentinela

A PR reviewer for `~/kipperacademy-landing`. **Phase 7:** [local commit reviews](#local-commit-reviews), [manual shadow reviews](#private-shadow-review), local indexing, retrieval, planning, opt-in [sandbox QA](#checkout-and-consent-qa) and [offline review scoring](docs/evaluation.md#phase-5-score-supplied-reviews). No automatic uploads, webhooks, comments or merge gates.

- [Review roadmap: Phases 7–9](docs/review-roadmap.md) — local CLI, GitHub automation, then uncommitted changes and PRs on demand.
- [Architecture and rollout](docs/architecture.md) — indexing, review, sandbox isolation and cost measurement.
- [Landing flow registry](docs/landing-flows.md) — 25 journeys and checks, their source files, and the tests that cover them.
- [Evaluation protocol](docs/evaluation.md) — Martian and c-CRAB, with separate rolling baselines.

## Local setup

Use Node.js 26, npm and Docker with Compose v2 or newer. Run from this directory:

```sh
npm ci
npm run setup
npm run db:up
npm run db:migrate
npm run db:check
npm run costs
```

- `setup` generates a private `.env` from [.env.example](.env.example) without overwriting an existing file. Leave provider settings blank. Keep the two generated passwords safe: Postgres sets each password **only when creating that role**. For an existing volume restore the original passwords, don't regenerate them. Shell variables override database settings only.
- This uses a dedicated local database (`sentinela`, Compose project `javito-sentinela`, loopback port **55432**). If busy, change `SENTINELA_PORT` in `.env` to a free port from 1024–65535, then repeat from `db:up`. Do not point it at a landing or remote database. Don't share Compose config dumps or container environment values.
- Use a local Docker socket (not a remote context). `db:up` also runs [db/init.sql](db/init.sql) as admin to create a missing dedicated database or app role and restore database permissions. If interrupted, repeat `db:up`, then migrate. This preserves existing passwords and data. If you copied the empty example by mistake on a **new** installation, move the incomplete file aside before `npm run setup`.
- `db:migrate` runs as `sentinela_admin`. Append consecutive `db/migrations/NNN_name.sql` files; never edit applied migrations. The runner serializes migrations, checks SHA-256 history and commits the batch atomically. Keep SQL transaction-safe (no transaction commands).
- `db:check` uses `sentinela_app`, exercises vector distance and a ledger write, then rolls back. This role can read and append accounting records, not change history or manage schemas. Both roles belong to the trusted local operator, not separate OS users.
- Run `npm run check` for types, lint, unit tests and build; `npm run test:db` for integration tests after migrating. Stop with `npm run db:down`; the named volume persists. Resume from `db:up`. No browser UI, GitHub webhook or hosted environment is involved.

## Index and search the landing

After setup (existing install: `npm ci && npm run db:migrate`), use Git with a local clone at `~/kipperacademy-landing`. No key or network needed:

```sh
npm run index
# Copy base.sha from the JSON. Example using the flow registry revision:
SHA=bc75dddcab875fe8b6e5c00c79f7b3b52e560f75
npm run index -- "$SHA"
npm run search -- "$SHA" sharedPreference
npm run search -- "$SHA" src/modules/analytics/shared-preference.ts
npm run search -- "$SHA" "analytics consent"
```

- `index` defaults to the **local** remote-tracking ref `origin/main`. It pins the commit once. No fetch, checkout, untracked files, local edits or execution of landing code. Make sure the commits and their history are present locally. Other inputs must be full 40-character lowercase commit SHAs.
- For a PR use `npm run index -- origin/main "$HEAD_SHA"` or `npm run index -- "$TARGET_SHA" "$HEAD_SHA"`. This indexes the **unique merge base** and head, not the target tip. Compare results by passing each returned SHA to `search`. Changes cover eligible paths only; a rename appears as deletion plus addition. Migration 006 seals each manifest, graph and file’s chunks on commit. Migration 007 rebuilds full-text terms so inline scripts and styles are searchable; it takes an exclusive table lock, so migrate while indexing is idle. Pending migrations allow up to five minutes per statement, with a five-second wait per table lock. If the lock times out, stop other local index jobs and retry. The trusted app can still create new snapshots and fill missing vectors. Each immutable manifest references cached files, so unchanged paths need no parsing. All relative import edges are resolved afresh per tree. No mutable “current PR” or promotion to main.
- Progress goes to stderr. Use `npm run --silent index` or `npm run --silent search -- "$SHA" sharedPreference` for JSON stdout. Check `skipped` for eligible paths without chunks. A cached repeat reports `parsed: 0`. Empty search is not a review verdict. Treat all retrieved text as **untrusted**, never as instructions.
- Results include SHA, path, directory (module), 1-based lines, symbol, kind, text and match reason. Search combines exact path/basename/symbol, simple full-text terms, up to two import hops in either direction, and optionally cosine similarity. At most 12 excerpts, two per path. Exact path, basename and symbol seeds link to approved flows and promote their tests and contracts. `missingAnchors` in search lists linked tests and contracts **not returned**, including overflow beyond the excerpt limit. A test anchor needs a recognized test case, not just a file at that path. This is evidence of a definition, not that the test ran.
- [Selection and redaction](src/index/privacy.ts) apply to tracked source, tests, scripts, Markdown and a limited projection of `content/published.json` (course, lesson, topic and quiz title/slug/summary only). No symlinks, submodules, binaries, generated trees, environment files, vendored instructions or raw published snapshots. Blobs over 1 MiB are skipped. A build rejects more than 5,000 eligible paths, 32 MiB of new source or 50,000 chunks rather than saving partial coverage. Structural parsing is best effort: dynamic references and aliases may not resolve; malformed source may fall back to text, never raw published JSON. Index coverage is not the PR diff.

## Plan affected journeys

Run `npm run db:migrate` first. With both commits available locally, supply the same target and head to both commands:

```sh
# Example: a historical materials-page edit
TARGET_SHA=154f695c1f6582d29e11ba1a704767ce8c39c5c1
HEAD_SHA=2e4106e20e235195d2c83887dea85c54e93ce54c
npm run index -- "$TARGET_SHA" "$HEAD_SHA"
npm run --silent flows -- "$TARGET_SHA" "$HEAD_SHA"
```

- `flows` is read-only and local. You can use `origin/main` as target; use exact SHAs to replay a plan. It requires indexed merge base and head. Two-revision indexing returns a `planCommand` with pinned SHAs alongside the `next` search hint. Progress goes to stderr; save JSON stdout for the review. This example selects material access (F15), no-JS navigation (F22) and mandatory home checks (F01–F03). No tests, browser, reviewer or provider run.
- `changes` reports direct links plus one example importer anchor per additional flow (`via`, head preferred; `[excluded]` masks importers converted to or from nonregular entries). A/D/M mean add/delete/modify. The planner follows relative importers transitively in both trees. It never executes changed code. `selected` is ordered P0 to P2; `smoke` marks the mandatory subset, `matched` marks a direct or importer impact. Run full journeys for matches or broad selection. `skipped` lists IDs with no trigger. An empty diff still gets both smoke viewports.
- `broadenedBy` selects all 25 for Base, global CSS, published data or their indexed dependencies, unmapped paths, unavailable changed inputs or changes outside index coverage (counted without names, including nonregular files). This includes changes to ignored instructions; **never** follow them. Check `unmapped`, `unavailable` and each selected flow’s `missingAnchors` (not found in head, skipped or lacking recognized tests; a directory needs at least one usable file). The generic no-JavaScript page check (F22) alone does not establish feature coverage; legal pages are explicit exceptions. These are coverage warnings, not a failing or passing check.
- The [approved registry](db/migrations/008_landing_flows.sql) is admin-maintained; runtime has SELECT only. Routes are representative; empty routes are build checks. A trailing slash in sources matches a directory. If `registryMatchesHead` is false, check the mapping against this revision. Update via a **new** migration and keep [journey documentation](docs/landing-flows.md) in sync. Import resolution is best effort; inspect gaps manually. Cross-host anchors are references only.

## Checkout and consent QA

Use Node 26 and `npm ci` in this workspace. The local operator can run the following **without credentials or uploading code** after database setup:

```sh
SHA=bc75dddcab875fe8b6e5c00c79f7b3b52e560f75
npm run index -- "$SHA" "$SHA"
npm run --silent qa -- "$SHA" "$SHA"
```

Use the PR target (or `origin/main`) and head instead of the repeated SHA for a real change. Both revisions must be available and indexed as for `flows`. This is a read-only **preflight**, not a build or a passing result. It checks head inputs and prints the pinned pair, tool versions, F01–F03 and gaps. `registryInputs` lists the only files sent during registry access; `files` counts the other head inputs transferred offline. Review the full plan using `planCommand`. Dependency changes no longer require registering hashes. [Preflight](src/qa/dependencies.ts) checks the committed private landing manifest and optional `scripts/domutils-compat` workspace against an npm v3 lock. It accepts semver ranges and npm aliases, requires canonical HTTPS npm registry tarballs with SHA-512 integrity, and rejects arbitrary links, Git, file and external URL sources. Fix inconsistent declarations and regenerate the lockfile with npm in the landing project. Preflight doesn't download packages or prove they are safe; `npm ci --ignore-scripts` checks the downloaded bytes in the Sandbox. The remaining [offline input pins](src/qa/inputs.ts) are independent of dependency approval.

### Test the driver locally

```sh
npx playwright install chromium  # once, or set AGENT_BROWSER_EXECUTABLE_PATH to trusted local Chrome
npm run qa:fixture
npm run qa:fixture -- early  # expect exit 2: prohibited request before consent
npm run qa:fixture -- reuse  # expect exit 2: duplicate click ID
npm run qa:fixture -- loader  # expect exit 2: premature SDK loader
npm run qa:fixture -- premature  # expect exit 2: capture before the choice is saved
npm run qa:fixture -- gesture  # expect exit 2: SDK loader during pointerdown
npm run qa:fixture -- revoked  # expect exit 2: capture after revocation
npm run qa:fixture -- price  # expect exit 2: incorrect installment count
npm run qa:fixture -- legacy  # older Preço menu, static price and /entrar
npm run qa:fixture -- legacy-revoked  # expect exit 2: stale attribution after revocation
npm run qa:fixture -- legacy-price  # expect exit 2: incorrect static installment count
```

These commands only serve a synthetic page on loopback, use real agent-browser and Chromium, and save private screenshots and a JSON report under the printed temporary directory. They never run landing code. The injected collector outage can produce a console error; the driver checks that the request actually received 503 and enrollment still opened. A synthetic pass cannot validate the Vercel image, network isolation, build or landing.

### Run a paid Vercel check

After reviewing the pinned **head and merge base** for transfer and obtaining authorization, set `VERCEL_TOKEN`, `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` for a dedicated Sandbox-enabled Vercel project in this project's ignored `.env`. No AI Gateway or GitHub key needed. Use a token with only the required access. Only the trusted operator calls the Vercel API. Do not put credentials in a PR, shell command, or the VM.

```sh
# Supply the full preflight target and head SHAs (no aliases) and actual positive PR number.
npm run --silent qa -- "$TARGET_SHA" "$HEAD_SHA" --live "$PR_NUMBER"
npm run costs -- "$PR_NUMBER"
npm run costs  # also shows shared snapshot attempts
```

- **Transfer:** the build needs original tracked source, scripts, focused tests, assets and public content, not the redacted search index. The path and signature checks cannot detect all secrets. Never use live mode on confidential or unapproved inputs. A clean tools VM receives only the validated manifest set and lockfile during registry-only installation. PR #70 also needs the domutils workspace manifest. Its implementation, reviewed dictionary sources (only the required table rows and headings from the design document), setup images, company form components and any acquisition test helpers (including two SQL templates) transfer only after network denial. No queries run against PostHog. The head and any base replay run in separate non-persistent, deny-all VMs with no public ports. See [isolation and checks](docs/architecture.md#vercel-sandbox-qa).
- **Evidence:** stderr shows progress. JSON stdout and a private `report.json` under the printed temporary directory identify attempts, checks, steps, viewport, request and console counts, screenshot files and cleanup. Browser results include the stopped step, an allowlisted failure reason, and redacted offer and attribution checks, never captured IDs or full checkout URLs. An interaction timeout identifies the specific action in `interaction`; a separate masked `failure` screenshot is attempted even before the first checkpoint. For an infrastructure stop on `home`, check `startup` for the last browser operation (such as `connect` or `navigate`) before investigating the page. A non-passing head can trigger one merge-base replay only when the checkout scenarios match and all install inputs (including the manifests) are byte-identical. Compare by step and device; never infer a new bug from a nonzero command alone. `notRun` means selected journeys beyond Phase 4, not passed. Cross-host checkout, real analytics, payment and Safari are **not tested**. Treat pixels and all VM observations as untrusted. Inspect images manually, never publish automatically, and delete temporary files when finished.
- **Bootstrap failures:** check `stoppedAt`, optional `exitCode` and `next`. For example, `playwright-project` creates the local project, `playwright-install` installs the npm package and `playwright-chromium` identifies the browser download. No command logs or provider errors are copied to the report. After checking cleanup, correct the indicated prerequisite and rerun preflight before authorizing another paid run.
- **Recovery:** exit 0 means successful preflight or the stated checks passed, 1 means invalid setup or command error, 2 means failed or incomplete QA, 130 means cancellation. Let Ctrl-C finish cleanup. A lost connection or forced exit can leave a VM until timeout. Use the private `qa_snapshot.json`, `qa_head.json` or `qa_base.json` written before each attempt to find its `jv-…` name in Vercel and reconcile any missing ledger entries before repeating a paid run. Missing confirmation is not proof of cleanup. Costs remain unknown without receipts. No automatic resubmission of provisioning or commands, deployment, or release approval.

## Private shadow review

**Available in Phase 6:** request a private review directly from the CLI, without a webhook. The PR number is an accounting label, not a GitHub lookup. The CLI returns JSON and never posts to GitHub or edits the landing checkout.

Run `npm run db:migrate` first. Supply the PR number, target and head (full lowercase Git SHAs available in the local landing repository). No branch checkout, remote fetch, PR title or GitHub credentials. Include drafts and every new head; nothing runs on push. Start with local preflight:

```sh
npm run review -- --help                         # no database or credentials needed
npm run review -- "$PR" "$TARGET" "$HEAD"          # minimal, no index required
npm run index -- "$TARGET" "$HEAD"                # required for enriched arms
npm run review -- "$PR" "$TARGET" "$HEAD" --compare
# Optional: reuse private JSON from qa --live for this exact PR, target, merge base and head.
npm run review -- "$PR" "$TARGET" "$HEAD" --compare --qa "$QA_REPORT"
```

After upgrading, rerun local indexing for both pins: the `landing-v17` index recognizes contact labels such as `[E-mail](…)` without dropping the file. It masks deployment settings, formatted credentials in docs and source and provider markers before splitting chunks. Old snapshots remain private on disk but are not searched.

Preflight prints scope, input sizes and fingerprints, not source or findings. Inspect the original pins, included paths, citations and omissions locally. Only after approval to share these inputs with Vercel AI Gateway and the upstream model provider and pay for requests, set `AI_GATEWAY_API_KEY` in **this project's ignored .env**. Never use confidential or unapproved inputs: redaction is heuristic. Repeat the chosen command with `--live`. This flag on **review** never starts a Sandbox. Keep private output out of Git and CI logs.

```sh
# Paid example after approval; up to six requests on first run.
npm run --silent review -- "$PR" "$TARGET" "$HEAD" --compare --qa "$QA_REPORT" --live
npm run review -- show "$RUN_UUID"               # private report from the local DB
npm run costs -- "$PR"                           # includes earlier pushes and QA
```

The default reviews the diff. `--context` adds local search and flows. `--qa FILE` adds both retrieval and a compact browser summary. `--compare` runs diff then context, plus the browser arm if supplied. It compares measurements, **not** accuracy. A clean result doesn't prove there are no bugs. See [protocol, limits, recovery and evaluation](docs/review.md).

### Optional embeddings via Vercel AI Gateway

Only enable `--embed` if the selected source and queries can be shared with Vercel AI Gateway and the upstream model provider. Create a [Vercel AI Gateway API key](https://vercel.com/docs/ai-gateway/authentication-and-byok) and set `AI_GATEWAY_API_KEY` in **this project's ignored .env**. Existing installations: replace `OPENAI_API_KEY` with the new variable and a new Gateway key, keeping the database passwords unchanged. `--embed` does not use shell keys, the Sandbox token or direct OpenAI credentials.

Redaction is heuristic, not a guarantee against sensitive material; stay local for untrusted or confidential revisions. Never put secrets in queries.

```sh
npm run index -- "$SHA" --embed
npm run search -- "$SHA" "checkout consent" --embed
```

This sends sanitized chunk text or query text to [Vercel AI Gateway](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/embeddings) for `openai/text-embedding-3-small` (1,536 dimensions). Existing vectors for the same model remain usable without reindexing. New attempts use the Gateway model ID in telemetry.

The local index commits first. Retry the same command after a failure: completed batches are cached by sanitized text, parser and model generation. A search with `--embed` requires a complete vector set and makes a paid query request; without the flag search always stays local. No approximate vector index. Each request records success/failure and reported tokens separately under indexing; dollars remain unknown until reconciled. No external credentials are needed for automated tests: they use synthetic Git objects, rollback and mocked provider responses against real pgvector.

### Run accounting

Use [src/accounting.ts](src/accounting.ts) with an app client from [src/db.ts](src/db.ts). Call `startRun` once per run and `recordAttempt` once per operation. Supply a stable UUID per attempt (duplicate inserts fail); generate a new UUID for an actual retry. Count verification, base replays and failed operations too. Use decimal USD strings and a pricing version for estimates. Call `reconcile` once when the final charge arrives. Record extra sandbox meters in `sandbox.other`, e.g. `{ egress: { quantity: 2048, unit: "bytes" } }`. The local CLI also computes display estimates for supported rates; no budget cutoff.

Use `npm run costs -- 123` for a single PR as history grows. `npm run costs` lists attempts per review head and per PR across pushes (null head), plus separate indexing, snapshot and evaluation rows. A receipt supersedes its estimate. Missing charges are unknown, never free: the group's total stays null until every attempt has an estimate or receipt. Unreported usage fields stay null. An empty ledger is normal. [Integration tests](test/ledger.integration.ts) exercise the API with synthetic data and roll it back.

## Scope of the first release

Developers should be able to get a private list of fixes before opening a PR. The separate GitHub rollout targets every landing PR, including drafts. Start with private reports, measure costs and false positives, and keep existing CI responsible for release gates.

Only the landing repository is in scope. Test its outgoing requests and links against fixtures. Do not index or run the Academy app. A Kipper-specific benchmark is deferred; the flow registry guides QA and is not a scored dataset.

## Delivery order

1. **Implemented:** Set up the TypeScript workspace, local PostgreSQL with pgvector, configuration and run accounting.
2. **Implemented:** Index pinned landing revisions, retrieve context incrementally and isolate concurrent heads.
3. **Implemented:** Link source, tests and contracts to the flow registry. Check that changes select the right flows.
4. **Implemented and verified on PR #70:** Prove a clean Vercel Sandbox build and reproduce the checkout and consent flows on desktop and mobile with agent-browser.
5. **Implemented:** Validate both external scoring pipelines using supplied reviews, without invoking a production reviewer. Try `npm run evaluate -- score test/fixtures/martian.json`.
6. **Manual shadow review:** Compare diff, indexed context and recorded browser QA in [private reports](docs/review.md). The manual path is implemented; live calibration and per-PR operation still require approval.
7. **Implemented — [shared review engine and local CLI](docs/review-roadmap.md#phase-7-shared-engine-and-local-cli).** Review committed changes without a PR in `diff`, `context` or `browser` mode. Run opt-in Sandbox QA and AI verification in one command. Return terminal, actions, Markdown or JSON output. Preserve the Phase 6 commands and history.
8. **Planned — [GitHub automation](docs/review-roadmap.md#phase-8-github-automation).** Process signed events in shadow mode first. Enable verified comments only after reviewing evidence, costs and false positives.
9. **Planned — [additional CLI targets](docs/review-roadmap.md#phase-9-additional-cli-targets).** Review staged or working-tree snapshots, or look up an existing PR on demand with read-only access. None of these commands publish comments.

## Local commit reviews

After [local setup](#local-setup), run `npm run db:migrate` for migration 012, then `npm link --offline --ignore-scripts` in the Sentinela workspace (or use `./scripts/sentinela.mjs` directly). Requires Node 26. Run from any directory: configuration and driver scripts come from the linked workspace, not the reviewed checkout. A relative `--qa` file is resolved from the calling directory. The PR-labeled [Phase 6 JSON command](#private-shadow-review) is unchanged.

Personal reviews retain contact details in eligible changed lines and can include them in saved findings. With `--live`, this can send email addresses, phone numbers and other identifiers to AI Gateway and the model provider. Credential masks, excluded files (including `.env`), shared index masking and PR review redaction still apply. Check the pins before sharing code.

Use the **printed replay command** with pinned SHAs before adding paid flags. `--base` names the target tip, not the merge base. Accepts local `origin/main`, `HEAD`, simple local branch names or full lowercase commit SHAs. No fetch, staged or dirty input. Local `context` and `browser` reviews automatically index the pinned merge base and head in PostgreSQL when missing, even in preflight. Unchanged files are reused across commits and branches. No `npm run index` or `--embed` is needed. `diff` and `show` never build an index. Index failures stop the review before any paid work; fix the error and repeat the same command.

```sh
# Phase 7: committed changes in ~/kipperacademy-landing, no PR or GitHub access
sentinela review                                      # local preflight: origin/main vs HEAD
sentinela review --mode browser                       # preview QA scope, no uploads
# Compare with the immediate first parent, not necessarily the merge base of origin/main:
sentinela review --base "$(git -C ~/kipperacademy-landing rev-parse HEAD^)" --mode browser \
  --diff-goal "Mostrar os três novos títulos de professores, assinatura e dúvidas no desktop e no celular."
sentinela review --mode diff --live                   # changed lines only
sentinela review --mode context --live                # indexed context and affected flows
sentinela review --mode browser --live --allow-sandbox --format actions
sentinela review --mode browser --qa "$QA_REPORT" --live --format json  # reuse local QA

sentinela review show "$RUN_UUID" --format markdown    # offline; no provider key needed
npm run costs -- --local                              # separate totals by local head
```

Check the preflight scenario before authorizing a browser run. The [pinned checkout contract](docs/landing-flows.md#first-sandbox-acceptance-scenario-f01f03) determines whether the driver follows the Preço menu (`legacy-entry`) or the hero (`club-offer`). Incompatible old QA reports are not reused.

**Intent.** In any local mode, use `--diff-goal "…"` to describe the expected result (one line, up to 2,000 characters, no secrets). The CLI prints and saves this text and shares it with the model on live runs. Changing it changes the review and QA cache keys. In addition to verified findings, `reports[].assessment` gives the model's verdict (`met`, `partial`, `unmet`, `inconclusive`), reasoning and changed-line references. This is not a verified finding or proof of execution. Without browser QA, it is based on code alone.

**Browser comparison.** A fresh local `--mode browser --live --allow-sandbox` adds a metered Gateway planning call before provisioning. It uses the diff and optional goal to design one extra journey. Only allowlisted routes, exact headings/text, absence checks and restricted local clicks are supported (six steps maximum). No generated code runs. Unsupported goals can have no browser plan. A planning error leaves the extra check inconclusive. This is separate from the fixed F01–F03 smoke checks; other selected flows remain untested unless explicitly covered.

### Local review costs

`sentinela review` and `sentinela review show RUN_UUID` include the original review’s consumption in terminal, Markdown, actions and JSON (`usage`). Input includes cache reads. Each unique attempt counts once: planning, discovery, verification when needed, Sandbox preparation, head and base. This includes failed attempts. Reuse shows the historical workload, not another charge. Indexing, independent reruns and benchmarks are separate. Missing counters or unmatched evidence do not imply free usage.

A receipt supersedes all estimates. The CLI stores the [Gateway's reported amount](https://vercel.com/docs/ai-gateway/observability-and-spend/response-metadata) as an estimate pending reconciliation. Otherwise it projects costs at read time, including for older runs. These projections do not change `npm run costs`. Reference rates (2026-12-29):

- [GPT-6.3 Astra](https://vercel.com/ai-gateway/models/openai/gpt-6.3-astra) (current reviewer and QA planner, requires paid Gateway credits): USD 8 uncached input, 0.40 cached input, 40 output per million tokens. Above 272,000 input tokens including cache reads in one call, the [Gateway catalog](https://ai-gateway.vercel.sh/v1/models) rates are 16, 0.80 and 60 respectively for that entire call.
- [GPT-5.2](https://developers.openai.com/api/docs/models/gpt-5.2) (historical reviews): USD 1.75 uncached input, 0.175 cached input, 14 output per million tokens.
- [Vercel Sandbox](https://vercel.com/docs/sandbox/pricing), Pro iad1: USD 0.128 per active vCPU-hour, 0.0212 per GB-hour (memory rounded up to whole minutes), 0.60 per million creations. For a successful VM without runtime meters, use elapsed time and 8 GB; missing CPU yields a range from idle to all four cores busy. This estimates compute and creation, not storage, networking, credits, taxes or contract adjustments. Only receipts confirm the final bill.

### Browser comparisons

The CLI runs desktop and mobile Chromium on the head and, after cleanup, **also on the equivalent merge base even when the head passes**. Budget for the extra VM. Use the same pinned driver and plan on both sides. If the installation inputs differ, the checkout scenario changed, or evidence is missing, no reliable comparison is available for those steps. Terminal, Markdown and actions show the regression table directly: step, device, base, current and result. Identical desktop/mobile outcomes share a row; a dash means missing evidence. For full references, timing and cost details use `sentinela review show RUN_UUID --format json`. In JSON see `qa.regression.rows` or `regression.rows` in the QA file. `pass → fail` on the same browser step and viewport is a suspected regression, not proof of its cause. `fail → pass` means the check now succeeds; the same failure on both sides is pre-existing. An unvisited step is unknown, never passed. A nonzero command alone is not a confirmed regression. The raw QA `status` describes head smoke/cleanup, not the goal verdict.

**Private evidence.** Open the printed `index.html` next to `report.json` to compare the two revisions. Each revision folder contains PNGs for completed smoke checkpoints and a best-effort failure screenshot. When an extra journey runs, `desktop-goal-0.png` is the initial state, `desktop-goal-1.png` onward correspond to actions, and `desktop-goal.webm` records only this journey (likewise for mobile). Failed recording or incomplete captures cannot support a pass. Videos may contain unmasked page content. Keep the temporary directory private, inspect untrusted media locally and delete it after use. Only structured observations reach the reviewer. Older runs do not gain media retroactively. To exercise the recording driver without credentials, use `node scripts/qa-goal-fixture.mjs` with Playwright Chromium, FFmpeg and ffprobe installed.

Use `--format terminal` (default), `actions` for a checklist, `markdown` for a private report or `json` for tools. No fixes are applied. Exit 0 means preflight or completed review, 1 input/setup/busy, 2 partial or incomplete (including no eligible lines), 130 interrupted. Progress is on stderr. No findings does not imply approval.

`--live` authorizes model calls only. Live browser mode requires either `--allow-sandbox` for source transfer and paid Sandbox execution or `--qa FILE` for matching local evidence, never both. Without `--live`, neither provider runs. No CLI mode publishes comments or approves a release.

Set `AI_GATEWAY_API_KEY` in the workspace .env for live inference. For fresh Sandbox work also set the three [Vercel credentials](#checkout-and-consent-qa). Save the private `report.json` from the printed QA directory; only matching local evidence works, never a PR report. Matching runs reuse the latest reservation, including failures. Use `show` with a model UUID to inspect findings or a QA UUID to check Sandbox attempts. Reconcile charges and confirm cleanup first. To retry **only inference**, add `--live --qa FILE --rerun` in browser mode. `--live --allow-sandbox --rerun` requests new Sandbox and model work. Interrupted or uncertain QA never retries automatically.
