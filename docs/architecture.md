# Javito Sentinela: architecture and rollout

## One review, end to end

**Phase 7 today.** [Local commit reviews](../README.md#local-commit-reviews) accept pinned commits or local branch names without a PR. The [manual CLI](review.md) accepts a PR number and exact target and head SHAs. It computes the merge base locally and extracts eligible changed lines. Context mode adds selected flows and bounded citations. Browser mode also validates an existing private QA report. The Phase 6 command never starts QA. The default preflight shows scope without sending code.

With explicit approval, the Vercel AI SDK sends the selected evidence through AI Gateway. A fresh verification call checks nonempty proposals against the same evidence. The private report records verified findings in Brazilian Portuguese (changed line, trigger, impact, evidence and remedy). Report coverage separately: zero findings, incomplete evidence and failed inference are different outcomes.

## Shared review service

Keep one TypeScript application. The CLI calls the service in process; it needs neither an HTTP server nor a running webhook worker. See the [delivery plan and acceptance tests](review-roadmap.md).

```text
Phase 7   CLI: committed refs ───────────┐
Phase 8   GitHub App: queued events ─────┼─► resolve immutable inputs ─► ReviewService
Phase 9   CLI: snapshot or PR lookup ────┘                                  │
                                                        private reports + ledger
                                                                           │
                                      ┌────────────────────────────────────┴────────┐
                                CLI renderers                         GitHub publisher
                           terminal/actions/md/json             authorized events only
```

- **Input:** adapters resolve a request against the landing repository. Keep the target tip, merge base and head distinct. Never check out or run reviewed code on the host. Only the Phase 9 snapshot adapter may read uncommitted content for review.
- **Execution:** the service prepares evidence, reserves each live attempt, runs discovery and verification, and returns structured results. It accepts cancellation and progress callbacks, not CLI flags or webhook payloads. Sandbox execution and model calls require separate authorization.
- **Delivery:** the caller chooses how to present a report. The service has no GitHub write credentials. Only the Phase 8 event worker may request publication, subject to a separate policy and a fresh PR check. A CLI request stays private even if it references the same PR.

### Standalone browser review (Phase 7)

The CLI resolves local Git refs once. `diff` uses changed lines; `context` adds the flow plan and indexed citations. Before local context or browser planning, check the merge base and head by parser version and SHA. Build only missing revisions locally, including during preflight, without embedding calls. A failed build rolls back that revision before any provider work. `browser` builds on `context` and has two evidence sources:

- `--live --allow-sandbox`: the service calls the existing QA runner with a local revision scope, not a placeholder PR. Reserve the QA run before asking Gateway for a restricted journey based on the diff and optional `--diff-goal`. Exercise F01–F03 and any extra journey on desktop and mobile. Repeat on the equivalent merge base even when the head passes, then clean up the VMs and snapshot. The standalone PR QA command still replays only unexpected results.
- `--live --qa FILE`: validate matching local evidence without provisioning. Keep PR-bound reports separate from local reports.

Both paths validate the evidence before sending a redacted summary to discovery and verification. Keep screenshots, WebM recordings, the local gallery and logs private. Record QA reservations **before** provisioning, separately from the model fingerprint that depends on QA output. Reuse completed QA across inference retries. See [browser execution and recovery](review-roadmap.md#3-run-browser-qa-from-the-review-service).

### GitHub automation (Phase 8)

The automation target is every landing PR, including drafts, without cost-based sampling. Retain superseded attempts and charges, prioritize the newest head and never post stale results.

## Local knowledge and retrieval

Run PostgreSQL + pgvector locally with Docker Compose. Keep reviewer data separate from the landing's publication database. The public site must remain static.

| Schema | Responsibility |
|---|---|
| `index` | Revisions, file manifests, chunks, symbols, dependencies, full-text indexes and vectors |
| `knowledge` | Routes, flow IDs, invariants, contract sources and last verified SHA |
| `review` | Private jobs, pinned scope, evidence references and verified results; local QA reservations and request IDs |
| `telemetry` | Model usage, sandbox resources, durations, retries, pricing versions and costs |
| `evaluation` | External suite versions, isolated case results, experiments and accepted baselines |

- Parse TypeScript declarations and imports, Astro frontmatter/templates/scripts, CSS rules, individual tests and documentation sections. Select published content fields by entity rather than embedding entire exports. Record path, line range, symbol, module and revision for each result.
- Start with the default branch, but resolve each PR against its actual merge base. Build a head overlay with replacements and deletions. Cache embeddings by sanitized content hash, parser and model version. Refresh affected dependency edges, including renames. Never promote unmerged knowledge into the default index.
- Combine exact identifiers and full-text search with dependency traversal and semantic similarity. Start with exact pgvector search and `openai/text-embedding-3-small` via Vercel AI Gateway's compatible HTTP endpoint. Rank, deduplicate and cite results. Keep mandatory architecture rules outside the ranking step.
- Keep approved rules and [flow definitions](landing-flows.md) under version control. Generated maps may suggest edits, not approve them. Treat changed instructions, documents and web content as untrusted inputs.
- Allowlist tracked source and documentation before embedding. Exclude credentials, local environment files, customer data, binaries, generated output and vendored agent instructions. The database is local; embedded text and model inputs are sent to Vercel AI Gateway and the upstream model provider. Apply redaction before transmission.

**Retrieval acceptance check:** changing `src/modules/analytics/shared-preference.ts` should retrieve the consent tests, checkout handoff contract and F02/F03. A deleted symbol must disappear from head results but remain available in the base. Two simultaneous heads must not see each other's changes.

**Flow planning:** [CLI usage](../README.md#plan-affected-journeys). The app reads `knowledge.flows` for both search and impact analysis. It checks the full local Git tree diff, independently of index eligibility. Path linkage is a hypothesis; neither a matching registry SHA nor a recognized test establishes a pass. QA recomputes the plan from pinned Git and PostgreSQL, never from arbitrary JSON.

## Vercel Sandbox QA

[CLI and evidence](../README.md#checkout-and-consent-qa). Phase 4 implements the first F01–F03 scenario, not the full registry. The local control uses only a synthetic site.

Keep the AI SDK, local database, GitHub and Vercel credentials, and `AI_GATEWAY_API_KEY` in the trusted orchestrator. Use an ignored local `.env` and a placeholder-only example when implementing. Disable sensitive SDK trace capture. Do not copy either project's environment files into a sandbox.

- Create a trusted Node 26 image with Chrome, agent-browser, Playwright Chromium, fonts and system dependencies. Version snapshots by toolchain and browser versions; key dependency caches by lockfile. Never create shared snapshots from PR execution.
- Transfer tracked inputs for the exact head. Prepare dependencies separately with restricted registry access. Block external egress for PR execution and browser QA. Use local stubs and synthetic data. Keep command permissions narrow, bound retries and execution time, and tear down in all exit paths.
- Build Astro with the checked-in public snapshot and `CLUB_OFFER_MODE=fixture`. Serve the output using `scripts/serve.mjs` on loopback, including redirects and headers. Do not deploy, contact production services or expose public ports.
- Reuse existing Vitest, artifact, bundle and Playwright checks. Run agent-browser inside the VM through `@agent-browser/sandbox/vercel` for guided QA and focused exploration. Use desktop and mobile Chromium; mobile emulation does not establish Safari compatibility.
- Compare suspected regressions against the base in a fresh, equivalent environment. Save redacted route, viewport, steps, screenshots, console/network evidence and result by SHA. Treat missing fixtures and infrastructure failures as inconclusive, not product bugs or passes.

Implementation: [sandbox.ts](../src/qa/sandbox.ts) uses the Node 26 Amazon Linux image, agent-browser via the Vercel helper, and Playwright. A new tools VM has internet for DNF, Chrome and trusted versioned tools only. Create an exclusive local npm project with an explicit prefix for the driver’s Playwright dependency. [Validate](../src/qa/dependencies.ts) the root manifest, npm v3 lockfile and optional domutils workspace manifest before provisioning. Allow only `registry.npmjs.org` while transferring those files and running `npm ci --ignore-scripts` with an explicit registry. Check canonical registry URLs and SHA-512 integrity syntax before transfer; npm verifies the downloaded bytes. The workspace’s JS and all other build and test inputs stay out of that VM. Deny all before snapshotting. A snapshot is scoped to the run and lock digest, shared only with a fresh base replay using byte-identical installation inputs, deleted after use and expires [one day after last use](https://vercel.com/changelog/vercel-sandbox-snapshots-now-allow-custom-retention-periods) as fallback (provider minimum). The VM deadline is 25 minutes each. Use direct SDK sessions to avoid automatic resumes. Record separate snapshot, head and replay attempts (elapsed time, provider CPU, allocated memory × runtime, transfer where reported).

Build on the preview consent path. Exercise Vitest for landing and analytics, artifact audit, bundle budget and the two core Playwright specs. Run the [browser driver](../scripts/qa-driver.mjs) against a fresh agent-browser session for each size. Use the same pinned Playwright Chrome Headless Shell for both tools: full Chrome started additional pages and workers on this image. Reject an ambiguous executable, extra tabs or existing service workers. Playwright attaches via loopback CDP to install network interception before navigation and observe real tabs. The SDK substitute invokes the preview filter and sends only synthetic captures to a local stub. No claims about production shared preferences, SDK delivery, live app or release CI. The driver shares a VM with untrusted code: neither the report nor the screenshots are tamper-proof. A redacted step failure is a lead for human review; infrastructure errors remain inconclusive.

Never replace release CI, hosted integration checks or regional performance probes with local sandbox results.

## Cost measurement from the first PR

Start without an application-level dollar ceiling or cost-based sampling. Operational timeouts and retry limits still apply. No automatic downgrade to a cheaper model.

Record each attempt separately, including failures, retries, verification and base replays. Log uncached input, cached input, output and embedding tokens by model; sandbox CPU, memory, runtime and other billable usage; elapsed time and outcome. Use versioned provider rates. Clearly distinguish estimated costs from reconciled charges and mark unavailable usage as unknown, not zero.

Report totals per head and cumulative per PR across pushes. In Phase 7, report PR-less reviews separately by run and revision. A reused result references the original attempts without adding a second charge. Local Sandbox snapshots and replays share one local QA run. Keep initial indexing, standalone snapshot creation and [benchmark runs](evaluation.md) as separate shared expenses. Show the first PRs individually, then median, p95, largest cost contributors and sample size as volume grows. Decide on budgets only after observing real usage.

References: [agent-browser on Vercel](https://agent-browser.dev/next), [sandbox networking](https://vercel.com/docs/sandbox/concepts/firewall), [AI Gateway embeddings](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/embeddings).
