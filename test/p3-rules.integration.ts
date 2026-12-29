import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { planFlows } from "../src/index/flows.ts";
import { buildRevision } from "../src/index/revision.ts";
import { search } from "../src/index/search.ts";
import { landing } from "./landing.ts";

async function fixture(t: TestContext, files: Record<string, string>) {
  const { repo, commit } = landing(t);
  const db = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
  });
  await db.query("BEGIN");
  let head = commit(files);
  await buildRevision(db, repo, head);
  return {
    async change(delta: Record<string, string | null>) {
      const base = head;
      head = commit(delta);
      await buildRevision(db, repo, head);
      return planFlows(db, repo, base, base, head);
    },
    lookup: (query: string) => search(db, head, query),
  };
}

const smoke = ["F01", "F02", "F03"];
const all = Array.from({ length: 25 }, (_, i) => `F${String(i + 1).padStart(2, "0")}`);
const id = (flow: { id: string }) => flow.id;

test("planFlows unions source, test and contract links in priority order without promoting smoke to matches", async (t) => {
  const header = "src/components/Header.astro";
  const campaign = "tests/course-campaigns/e2e/campaign.spec.ts";
  const portal = "docs/portal-course-access.md";
  const { change, lookup } = await fixture(t, { [header]: "<header />" });
  const plan = await change({
    [header]: "<header>Menu</header>",
    [campaign]: "test('join', () => {});",
    [portal]: "# Portal access",
  });
  assert.deepEqual(plan.broadenedBy, []);
  assert.deepEqual(Object.fromEntries(plan.changes.map((c) => [c.path, c.direct])), {
    [header]: ["F04", "F18", "F20"],
    [campaign]: ["F11", "F20"],
    [portal]: ["F06", "F07"],
  });
  assert.deepEqual((await lookup(campaign)).flows, ["F11", "F20"]);
  assert.deepEqual((await lookup(portal)).flows, ["F06", "F07"]);
  const matches = ["F04", "F06", "F07", "F11", "F18", "F20"];
  assert.deepEqual(plan.selected.map(id), [...smoke, ...matches]);
  assert.deepEqual(plan.selected.filter((f) => f.matched).map(id), matches);
  assert.deepEqual(plan.selected.filter((f) => f.smoke).map(id), smoke);
  assert.deepEqual(
    plan.skipped,
    all.filter((f) => !smoke.includes(f) && !matches.includes(f)),
  );
  assert.equal(plan.smoke.route, "/");
  assert.deepEqual(plan.smoke.viewports, [
    [1440, 900],
    [390, 844],
  ]);
  assert.deepEqual(plan.smoke.checks, [
    "Reach #preco",
    "Inspect enrollment destination",
    "No analytics before consent",
  ]);
});

test("planFlows traverses cycles from both source and test anchors, preferring head once per flow", async (t) => {
  const quiz = "src/modules/quizzes/render.ts";
  const graph = "tests/performance/graph.test.ts";
  const leaf = "src/lib/cost.ts";
  const { change } = await fixture(t, {
    [quiz]: "import '../../lib/a';",
    [graph]: "import '../../src/lib/a'; test('budget', () => {});",
    "src/lib/a.ts": "import './b';",
    "src/lib/b.ts": "import './a'; import './cost';",
    [leaf]: "export const cost = 1;",
  });
  const plan = await change({ [leaf]: "export const cost = 2;" });
  assert.deepEqual(plan.broadenedBy, []);
  assert.deepEqual(plan.selected.map(id), [...smoke, "F13", "F24"]);
  assert.deepEqual(plan.changes[0]?.via, [
    { id: "F13", from: quiz, side: "head" },
    { id: "F24", from: graph, side: "head" },
  ]);
});

test("planFlows and search agree on changed consent evidence and warn when definitions disappear", async (t) => {
  const preference = "src/modules/analytics/shared-preference.ts";
  const consent = "tests/analytics/e2e/consent.spec.ts";
  const unit = "tests/analytics/consent.test.ts";
  const checkout = "tests/analytics/cross-host/checkout.spec.ts";
  const contract = "docs/checkout-handoff.md";
  const { change, lookup } = await fixture(t, {
    [preference]: "export const sharedPreference = false;",
    "src/modules/analytics/empty.ts": "",
    "src/components/Consent.astro": "<dialog />",
    [consent]: "test('refuse', () => {});",
    [unit]: "it('persist', () => {});",
    [checkout]: "test('click', () => {});",
    [contract]: "# Checkout handoff",
  });
  const plan = await change({ [preference]: "export const sharedPreference = true;" });
  assert.deepEqual(plan.selected.map(id), smoke);
  assert.deepEqual(plan.selected.filter((f) => f.matched).map(id), ["F02", "F03"]);
  assert.deepEqual(plan.selected.find((f) => f.id === "F02")?.missingAnchors, []);
  const evidence = await lookup(preference);
  assert.deepEqual(evidence.flows, ["F02", "F03"]);
  assert.deepEqual(evidence.missingAnchors, []);
  for (const path of [consent, unit, checkout, contract]) {
    assert.ok(
      evidence.results.some(
        (r) =>
          r.sha === plan.head &&
          r.path === path &&
          r.reason === "flow" &&
          (path === contract || r.kind === "test"),
      ),
    );
  }
  const lostTest = await change({ [consent]: "export const helper = true;" });
  assert.deepEqual(lostTest.broadenedBy, ["unavailable"]);
  assert.deepEqual(lostTest.selected.map(id), all);
  assert.deepEqual((await lookup(preference)).missingAnchors, [consent]);
  const removed = await change({ [preference]: null, [contract]: null });
  assert.deepEqual(removed.broadenedBy, []);
  assert.deepEqual(removed.selected.find((f) => f.id === "F02")?.missingAnchors, [
    "src/modules/analytics/",
    consent,
    contract,
  ]);
});

test("F22 feature reachability does not depend on which page sorts first", async (t) => {
  const page = "---\nimport '../lib/shared';\n---\n<main/>";
  const shared = "src/lib/shared.ts";
  const { change } = await fixture(t, {
    "src/pages/aaa.astro": page,
    "src/pages/termos.astro": page,
    [shared]: "export const count=1;",
  });
  const first = await change({ [shared]: "export const count=2;" });
  await change({ "src/pages/aaa.astro": null, "src/pages/zzz.astro": page });
  const last = await change({ [shared]: "export const count=3;" });
  for (const plan of [first, last]) {
    assert.deepEqual(plan.unmapped, []);
    assert.deepEqual(plan.selected.map(id), [...smoke, "F22"]);
  }
});

test("planFlows distinguishes legal pages from generic F22 links and broadens for published data", async (t) => {
  const legal = "src/pages/termos.astro";
  const unknown = "src/pages/unregistered.astro";
  const { change } = await fixture(t, { [legal]: "<main />" });
  const terms = await change({ [legal]: "<main>Terms</main>" });
  assert.deepEqual(terms.selected.map(id), [...smoke, "F22"]);
  const gap = await change({ [unknown]: "<main>New feature</main>" });
  assert.deepEqual(gap.changes[0]?.direct, ["F22"]);
  assert.deepEqual(gap.unmapped, [unknown]);
  assert.deepEqual(gap.broadenedBy, ["unmapped"]);
  assert.deepEqual(gap.selected.map(id), all);
  const release = await change({
    "content/published.json": JSON.stringify({ courses: [{ slug: "demo", title: "Demo" }] }),
  });
  assert.deepEqual(release.broadenedBy, ["global"]);
  assert.deepEqual(release.selected.map(id), all);
  assert.deepEqual(release.selected.filter((f) => f.matched).map(id), ["F08"]);
});
