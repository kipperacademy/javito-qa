import { success } from "./qa-provider.ts";

// Synthetic Phase 4 live output. No sandbox, landing checkout or real report required.
export function sample(pins: { pr: number; target: string; base: string; head: string }) {
  const snapshotAttempt = "11111111-1111-4111-8111-111111111111";
  const attempt = "22222222-2222-4222-8222-222222222222";
  const dir = "/private/synthetic-qa";
  const viewports = [
    [1440, 900],
    [390, 844],
  ];
  return {
    ...pins,
    status: "pass",
    cleanup: true,
    next: "Inspect private evidence.",
    dir,
    snapshotAttempt,
    snapshotName: `jv-${snapshotAttempt.replaceAll("-", "")}`,
    route: "/",
    fixture: "preview / CLUB_OFFER_MODE=fixture / intercepted collector",
    flows: ["F01", "F02", "F03"].map((id) => ({
      id,
      expected: "synthetic",
      matched: false,
      missingAnchors: [],
    })),
    coverage: {
      advice: "Inspect gaps.",
      excludedChanges: 0,
      unmappedCount: 0,
      unavailableCount: 0,
      gaps: [],
    },
    viewports,
    notRun: ["F22"],
    skipped: ["F25"],
    broadenedBy: [],
    registryMatchesHead: false,
    planCommand: `npm run flows -- ${pins.target} ${pins.head}`,
    downstreamCheckout: "not tested",
    versions: {
      image: "vercel/sandbox/node:al-26",
      node: "v26.8.1",
      chrome: "150.0.0.0",
      agentBrowser: "0.45.1",
      playwright: "1.65.1",
      lock: "db9f7187ce48c698a6bf306f55abeccd545f3d64194ecced0d5d042cdeea0e9f",
    },
    headRun: {
      sha: pins.head,
      folder: `${dir}/head-${pins.head}`,
      attempt,
      name: `jv-${attempt.replaceAll("-", "")}`,
      cleanup: true,
      status: "pass",
      build: "pass",
      checks: { vitest: "pass", artifact: "pass", budget: "pass", playwright: "pass" },
      results: ["desktop", "mobile"].map((device, i) => ({
        device,
        viewport: viewports[i],
        ...structuredClone(success),
        images: [`${device}-home.png`, `${device}-price.png`],
      })),
    },
    baseRun: { status: "not run", reason: "No unexpected result" },
  };
}
