# Javito Sentinela: architecture and rollout

## One review, end to end

1. A local CLI initially takes an exact base and head. Later, a GitHub App receives signed events for every landing PR, including drafts, and new revisions. Deduplicate deliveries by repository, PR, base SHA, head SHA and reviewer version. Reopening an unchanged PR reuses its run. An explicit rerun creates a new attempt.
2. A trusted TypeScript orchestrator computes the merge base, diff and affected flows. Use Git objects, not the developer's working tree. Never check out or execute PR code on the host.
3. Retrieve a bounded set of relevant source, contracts and tests. In parallel, start an isolated QA run. Log which flows were selected, why, and what was skipped.
4. The [manual Vercel AI SDK reviewer](review.md), using AI Gateway, receives the diff, cited context and QA evidence. An independent verification pass checks attribution to this change, removes duplicates and discards speculation, style preferences and unrelated defects.
5. Produce a private report in shadow mode. A finding needs a changed-line anchor, triggering condition, consequence, evidence and actionable remedy. Zero findings is valid. Report incomplete coverage separately. Later, publish verified findings in Brazilian Portuguese only after confirming that the reviewed head is still current.

No landing PR is skipped for cost. If a push supersedes a run, retain its status and charges, prioritize the new head and never post stale results.

## Local knowledge and retrieval

Run PostgreSQL + pgvector locally with Docker Compose. Keep reviewer data separate from the landing's publication database. The public site must remain static.

| Schema | Responsibility |
|---|---|
| `index` | Revisions, file manifests, chunks, symbols, dependencies, full-text indexes and vectors |
| `knowledge` | Routes, flow IDs, invariants, contract sources and last verified SHA |
| `review` | PRs, runs, attempted checks, findings, redacted evidence references and feedback |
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

Implementation: [sandbox.ts](../src/qa/sandbox.ts) uses the Node 26 Amazon Linux image, agent-browser via the Vercel helper, and Playwright. A new tools VM has internet for DNF, Chrome and trusted versioned tools only. Create an exclusive local npm project with an explicit prefix for the driver’s Playwright dependency. Switch to npm registry only for the exact, coherent pinned set (root manifest, lockfile and, for PR #70, the workspace manifest) and `npm ci --ignore-scripts`. The workspace’s JS and all other build and test inputs stay out of that VM. Deny all before snapshotting. A snapshot is scoped to the run and lock digest, shared only with a fresh base replay, deleted after use and expires [one day after last use](https://vercel.com/changelog/vercel-sandbox-snapshots-now-allow-custom-retention-periods) as fallback (provider minimum). The VM deadline is 25 minutes each. Use direct SDK sessions to avoid automatic resumes. Record separate snapshot, head and replay attempts (elapsed time, provider CPU, allocated memory × runtime, transfer where reported).

Build on the preview consent path. Exercise Vitest for landing and analytics, artifact audit, bundle budget and the two core Playwright specs. Run the [browser driver](../scripts/qa-driver.mjs) against a fresh agent-browser session for each size. Use the same pinned Playwright Chrome Headless Shell for both tools: full Chrome started additional pages and workers on this image. Reject an ambiguous executable, extra tabs or existing service workers. Playwright attaches via loopback CDP to install network interception before navigation and observe real tabs. The SDK substitute invokes the preview filter and sends only synthetic captures to a local stub. No claims about production shared preferences, SDK delivery, live app or release CI. The driver shares a VM with untrusted code: neither the report nor the screenshots are tamper-proof. A redacted step failure is a lead for human review; infrastructure errors remain inconclusive.

Never replace release CI, hosted integration checks or regional performance probes with local sandbox results.

## Cost measurement from the first PR

Start without an application-level dollar ceiling or cost-based sampling. Operational timeouts and retry limits still apply. No automatic downgrade to a cheaper model.

Record each attempt separately, including failures, retries, verification and base replays. Log uncached input, cached input, output and embedding tokens by model; sandbox CPU, memory, runtime and other billable usage; elapsed time and outcome. Use versioned provider rates. Clearly distinguish estimated costs from reconciled charges and mark unavailable usage as unknown, not zero.

Report totals per head and cumulative per PR across pushes. Keep initial indexing, snapshot creation and [benchmark runs](evaluation.md) as separate shared expenses. Show the first PRs individually, then median, p95, largest cost contributors and sample size as volume grows. Decide on budgets only after observing real usage.

References: [agent-browser on Vercel](https://agent-browser.dev/next), [sandbox networking](https://vercel.com/docs/sandbox/concepts/firewall), [AI Gateway embeddings](https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-chat-completions/embeddings).
