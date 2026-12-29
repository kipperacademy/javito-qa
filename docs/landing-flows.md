# Landing flow registry

Source: `~/kipperacademy-landing`, local `origin/main` at `bc75dddcab875fe8b6e5c00c79f7b3b52e560f75`. This is a source and test inventory, not a browser execution report. Refresh the mapping when the reviewed revision differs. All paths below refer to the landing repository.

## Selection and evidence

- Every PR gets review and a desktop/mobile home smoke check: load `/`, reach `#preco`, inspect the enrollment destination and confirm no analytics before consent. Use fresh storage and intercepted destinations.
- Expand checks through changed modules, importers, shared components, routes and tests. Priorities guide order, not whether an affected flow is required. A change to `src/layouts/Base.astro` or global styling calls for broad coverage across page families. For unmapped changes, broaden coverage and flag the mapping gap.
- Each execution records flow ID, revision, fixture, viewport, steps, expected and observed results, and redacted evidence. Distinguish pass, fail, not run and inconclusive. Reproduce suspected regressions on the base under the same conditions.
- The [revision profiles](../src/index/profiles.ts) extend the baseline F23 mapping with `/llms.txt`, `src/modules/landing/support.ts`, `scripts/ci/smoke.ts` and `tests/seo/e2e/llms.spec.ts`. Check public contact links against the support page.
- Source paths in the tables are relative to `src/`. Test paths are relative to `tests/`. A test is an anchor, not proof that it covers every scenario.

## P0 — Purchase, trust, learning continuity and publication

| ID | Journey and expected result | Source | Test anchor |
|---|---|---|---|
| F01 | `/` → Começar Agora → `#preco` → each enrollment link. Price agrees across the page; checkout opens in a new tab with the original offer. | `pages/index.astro`, `modules/landing/club-offer.ts` | `landing/e2e/landing.spec.ts` |
| F02 | Fresh visit → refuse → reload → accept → revoke. No tracking before consent; refusal persists and revocation stops capture. | `modules/analytics/`, `components/Consent.astro` | `analytics/e2e/consent.spec.ts` |
| F03 | Activate the purchase CTA with and without consent. Only permitted clicks receive distinct attribution; preserve destination and offer. | `modules/analytics/`, `pages/index.astro` | `analytics/e2e/consent.spec.ts` |
| F04 | Open the member link from desktop and mobile navigation. Inspect the login destination in a new tab; retain the landing page. | `components/Header.astro` | `landing/e2e/landing.spec.ts` |
| F05 | `/cursos-de-programacao` → course → free lesson. Dismiss signup or disable storage. Reading and watching remain available. | `pages/cursos-de-programacao/`, `modules/course-signups/` | `courses/e2e/signup.spec.ts` |
| F06 | Save a lesson → complete optional signup → reload → change identity. Persist the pending completion only for the right account; cancellation does not complete it. | `modules/progress/` | `progress/e2e/account-progress.spec.ts` |
| F07 | Open `/continuar-nos-cursos` with a synthetic fragment. Clear the code before exchange; valid response opens the catalog, expiry offers recovery without inheriting a previous identity. | `pages/continuar-nos-cursos.astro`, `modules/progress/portal-access.ts` | `progress/e2e/portal-access.spec.ts` |
| F08 | Build a valid published snapshot, then exercise invalid or missing release fixtures. Reject invalid content rather than silently replacing the live release with seed data. Do not publish. | `modules/publishing/`, `../scripts/build/prepare.ts` | `publishing/published-snapshot.test.ts`, `publishing/build.test.ts` |

### First sandbox acceptance scenario: F01–F03

The pinned source selects the scenario before the browser opens. The steps below describe `club-offer`. For revisions with the historical `academyCheckoutUrl` template ending in `/entrar` and no `club-offer.ts`, [the legacy profile](../src/index/profiles.ts) follows **Preço** in the desktop header or mobile menu to `#preco`, checks R$ 1.057 cash, 12 × R$ 98 and the FAQ total of R$ 1.176, and intercepts `/entrar`. Repeated accepted clicks may share the same session ID and timestamp. After revocation the outgoing URL must be clean even if a prior click changed the link. The driver never falls back after a missing selector. Compare with the merge base only under the same scenario. The planner lists unavailable feature families separately as `inactive` when neither tree has their implementation or tests.

Use `CLUB_OFFER_MODE=fixture`, a local collector stub and fresh browser contexts at 1440 × 900 and 390 × 844. Intercept checkout before any external navigation. Read the landing-side contract in `docs/checkout-handoff.md`.

1. Record the original checkout target and offer. Follow the hero CTA and verify pricing and both checkout links are reachable without obstruction.
2. With no decision, then after explicit refusal and reload, confirm no analytics requests and no `lp_click_id` or `lp_click_at` on the outgoing URL.
3. With consent, activate twice using pointer and keyboard. Inspect distinct click IDs, timestamps, unchanged offer and original page. Confirm the source link has not accumulated attribution parameters.
4. Revoke consent, repeat and verify the outgoing destination no longer carries attribution. Simulate collector failure and check that enrollment still works.
5. Save redacted request summaries and screenshots. For an unexpected result, repeat on the merge base. Mark downstream checkout processing **not tested**. The cross-host suite requires a second repository and is out of scope.

## P1 — Product journeys

| ID | Journey and expected result | Source | Test anchor |
|---|---|---|---|
| F09 | Catalog → course → lesson → next/previous. Follow published outline order, including grouped lessons. | `modules/courses/` | `courses/e2e/macro-topics.spec.ts` |
| F10 | Play → pause → return → resume → finish. Opening an unplayed lesson must not overwrite resume state. | `modules/progress/` | `progress/e2e/player.spec.ts`, `courses/e2e/unplayed-resume.spec.ts` |
| F11 | Course `/inscricao` → contact → profile → first lesson. Retry failed requests without duplicate submission. | `modules/course-campaigns/` | `course-campaigns/e2e/campaign.spec.ts` |
| F12 | Dismiss optional invitation → navigate → open another tab. Respect frequency and only remember confirmed registration. | `modules/course-signups/` | `courses/e2e/signup.spec.ts` |
| F13 | `/provas` → answer → resume → grade → retry. Retain the original release or offer a fresh start if unavailable. | `modules/quizzes/` | `quizzes/e2e/quiz.spec.ts` |
| F14 | `/empresas` → diagnosis → failed save → retry. Intercept WhatsApp navigation only after success; closing cancels redirection. | `modules/company-leads/` | `landing/e2e/diagnostico.spec.ts` |
| F15 | `/materiais-gratuitos` → request a material → authorize. Catalog stays public; access applies only to the requested item. | `modules/materials/` | `materials/e2e/materials.spec.ts` |
| F16 | `/skills` → search → collection → skill → copy. Recover from empty searches and support manual copying. | `modules/skills/` | `skills/e2e/catalog.spec.ts` |
| F17 | Simulate scheduled maintenance, expiry and lookup timeout. Gate affected links only during a confirmed active window. | `modules/landing/maintenance-browser.ts` | `landing/e2e/maintenance.spec.ts` |

## P2 — Experience and discoverability

| ID | Journey and expected result | Source | Test anchor |
|---|---|---|---|
| F18 | Narrow viewport → enlarge text → use menu and hero CTA. No clipping, overlap or duplicate headings. | `styles/landing.css`, `components/Header.astro` | `landing/e2e/mobile-hero.spec.ts` |
| F19 | `/ai-engineer` → audience check → track or free Java recommendation. Links reach the intended guide or course. | `modules/landing/audience-check.ts` | `landing/e2e/audience-check.spec.ts` |
| F20 | Navigate skip link, menu and dialogs using keyboard. Check focus entry, Escape and return to trigger. | `components/Header.astro`, `modules/course-campaigns/` | `landing/e2e/landing.spec.ts`, `course-campaigns/e2e/campaign.spec.ts` |
| F21 | Enable reduced motion and reload. Keep readable static hero content and avoid animation loading. | `modules/landing/flipwall.ts` | `landing/e2e/landing.spec.ts` |
| F22 | Disable JavaScript. Verify home, syllabus, course navigation and legal pages remain usable. | `pages/`, `components/Footer.astro` | `courses/e2e/courses.spec.ts`, `seo/e2e/legal.spec.ts` |
| F23 | Inspect initial HTML, canonical links, sitemap, robots policy and preview metadata against the fixture environment. | `modules/seo/`, `pages/sitemap.xml.ts` | `seo/artifact.test.ts`, `seo/e2e/share.spec.ts` |
| F24 | Build and audit route bundles against existing budgets. Do not infer regional CDN performance from loopback. | `modules/publishing/budgets.ts` | `performance/budgets.test.ts`, `performance/graph.test.ts` |
| F25 | Open topics and lessons; compare visible authorship, source credits and structured data with published content. | `modules/content/authorship.ts`, `pages/topicos/` | `seo/e2e/credits.spec.ts` |

For all external interactions use synthetic accounts, intercepted destinations and local responses. Do not infer backend correctness from a successful client-side check. This registry guides QA; it is not a benchmark corpus.
