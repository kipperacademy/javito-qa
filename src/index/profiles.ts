import type { Flow } from "./flows.ts";

export type Scenario = "legacy-entry" | "club-offer";

// Resolve from the pinned manifest, never the checkout, rendered DOM or a failed
// assertion. A missing hero alone must not relax the modern offer contract.
export const scenarioSQL = `CASE WHEN EXISTS (
  SELECT FROM "index".manifest m JOIN "index".files f ON f.id=m.file_id
  JOIN "index".chunks c USING(file_id)
  WHERE m.revision=r.revision AND f.path='src/modules/landing/maintenance.ts'
    AND c.kind='declaration' AND c.symbol='academyCheckoutUrl' AND c.body LIKE '%/entrar\`%'
) AND NOT EXISTS (
  SELECT FROM "index".manifest m JOIN "index".files f ON f.id=m.file_id
  WHERE m.revision=r.revision AND f.path='src/modules/landing/club-offer.ts'
) THEN 'legacy-entry' ELSE 'club-offer' END`;

const landing = "tests/landing/e2e/landing.spec.ts";
const consent = "tests/analytics/e2e/consent.spec.ts";
const checkout = "src/modules/landing/maintenance.ts";
const header = "src/components/Header.astro";
const home = "src/pages/index.astro";
const courses = "src/pages/cursos-de-programacao/";
const lesson = `${courses}[cursoSlug]/[aulaSlug].astro`;
const support = "src/modules/landing/support.ts";

// Historical anchors and expectations for the static-price, session-attribution
// landing. Do not delete an anchor just because the reviewed change removed it.
const legacy: Record<string, Partial<Flow>> = {
  F01: {
    expected:
      "Header Preço → #preco → enrollment links. Static price agrees across both sections and FAQ; /entrar opens in a new tab.",
    sources: [home, header, checkout, "src/styles/landing.css"],
    tests: [landing],
    contracts: [],
  },
  F02: { contracts: [] },
  F03: {
    expected:
      "Before consent and after revocation use /entrar without attribution. Accepted clicks may share a session ID and timestamp.",
    sources: ["src/modules/analytics/", home, "src/components/Consent.astro", checkout],
    tests: [consent, "tests/analytics/consent.test.ts"],
    contracts: [],
  },
  F04: { tests: [landing] },
  F05: {
    expected:
      "Catalog → course → free lesson. Reading and watching remain available without signup.",
    sources: [courses],
    tests: ["tests/courses/e2e/courses.spec.ts"],
  },
  F06: {
    expected:
      "Complete a lesson and reload. Completion persists locally when storage is available.",
    sources: ["src/modules/progress/", lesson],
    tests: ["tests/progress/store.test.ts"],
    contracts: [],
  },
  F08: {
    expected:
      "The build consumes the published content snapshot. Compare the release metadata with the served artifact.",
    tests: ["tests/publishing/build.test.ts"],
    contracts: ["docs/operations.md"],
  },
  F09: {
    expected: "Catalog → course → lesson → next/previous. Follow published outline order.",
    sources: [courses, "src/components/LessonNavigation.astro", "src/components/CourseCard.astro"],
    tests: ["tests/courses/e2e/courses.spec.ts"],
  },
  F10: { sources: ["src/modules/progress/", lesson] },
  F14: {
    expected: "Open /empresas and inspect the direct WhatsApp and email support destinations.",
    sources: ["src/pages/empresas.astro", support],
    tests: ["tests/landing/e2e/empresas.spec.ts"],
  },
  F18: {
    expected:
      "Narrow viewport → open mobile menu → Preço. No clipping, overlap or duplicate headings.",
    tests: [landing],
  },
  F20: { sources: [header, "src/components/Consent.astro"], tests: [landing, consent] },
  F22: {
    expected:
      "With JavaScript disabled, verify home, course navigation and legal pages remain usable.",
    sources: ["src/pages/", "src/components/Footer.astro"],
  },
  F24: { contracts: ["docs/performance-baseline.md"] },
  F25: { tests: ["tests/seo/e2e/credits.spec.ts"] },
};

const absent = new Set(["F07", "F11", "F12", "F15", "F16", "F19"]);

export function profile(flows: Flow[], scenario: Scenario) {
  return flows.map((flow) => {
    if (flow.id === "F23")
      return {
        ...flow,
        routes: [...flow.routes, "/llms.txt"],
        expected: `${flow.expected} Check /llms.txt links and public support contacts against the page.`,
        sources: [...flow.sources, support, "scripts/ci/smoke.ts"],
        tests: [...flow.tests, "tests/seo/e2e/llms.spec.ts"],
      };
    return scenario === "legacy-entry" ? { ...flow, ...legacy[flow.id] } : flow;
  });
}

export function notApplicable(flow: Flow, scenario: Scenario, paths: Set<string>) {
  if (scenario !== "legacy-entry" || !absent.has(flow.id)) return false;
  // F12 also has a generic courses anchor, which predates invitations.
  return ![...flow.sources, ...flow.tests].some(
    (path) =>
      path !== courses &&
      (path.endsWith("/") ? [...paths].some((p) => p.startsWith(path)) : paths.has(path)),
  );
}
