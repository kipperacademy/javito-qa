import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { type Flow, planFlows } from "../src/index/flows.ts";
import { buildRevision } from "../src/index/revision.ts";
import { search } from "../src/index/search.ts";
import { landing } from "./landing.ts";

test("approved registry retains all documented journeys, sources and test anchors", async () => {
  const db = await connect(loadConfig(), "app");
  try {
    const docs = readFileSync("docs/landing-flows.md", "utf8");
    const { rows } = await db.query<Flow>("SELECT * FROM knowledge.flows ORDER BY priority,id");
    assert.equal(rows.length, 25);
    for (const [i, f] of rows.entries()) {
      assert.equal(f.id, `F${String(i + 1).padStart(2, "0")}`);
      assert.equal(f.priority, i < 8 ? 0 : i < 17 ? 1 : 2);
      assert.ok(docs.includes(f.verified_sha));
      const line = docs.split("\n").find((l) => l.startsWith(`| ${f.id} |`));
      assert.ok(line);
      const fields = line.split("|").map((x) => x.trim());
      assert.equal(fields[2], f.expected);
      for (const [, s] of fields[3]?.matchAll(/`([^`]+)`/g) ?? [])
        assert.ok(s && f.sources.includes(s.startsWith("../") ? s.slice(3) : `src/${s}`));
      for (const [, s] of fields[4]?.matchAll(/`([^`]+)`/g) ?? [])
        assert.ok(f.tests.includes(`tests/${s}`));
    }
  } finally {
    await db.end();
  }
});

test("flow plans use both dependency graphs and retain smoke and gaps", async (t) => {
  const { commit, repo } = landing(t);
  const source = "src/modules/skills/search.ts";
  const old = "src/lib/old.ts";
  const base = commit({
    "src/pages/index.astro": "---\nimport '../styles/global.css';\n---\n<main/>",
    "src/styles/global.css": '@import "./reset.css";',
    "src/styles/reset.css": "body { color: red; }",
    "src/pages/new.astro": "---\nimport '../lib/new';\n---\n<main/>",
    "src/lib/new.ts": "export const x=1;",
    "tests/analytics/consent.test.ts": "import './helper'; test('case',()=>{});",
    "tests/analytics/helper.ts": "export const helper=1;",
    [source]: "import '../../lib/middle';",
    "src/lib/middle.ts": "import './old';",
    [old]: "export const sample=1;",
  });
  const head = commit({ [old]: null });
  const other = commit({ "src/modules/quizzes/browser.ts": "export const quiz=1;" });
  const global = commit({ "src/layouts/Base.astro": "<slot />" });
  const unknown = commit({ ".env": "fixture", "src/new.ts": "export const gap=1;" });
  const extra = commit({
    "src/styles/reset.css": "body { color: blue; }",
    "src/lib/new.ts": "export const x=2;",
    "tests/analytics/helper.ts": "export const helper=2;",
  });
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    for (const sha of [base, head, other, global, unknown, extra])
      await buildRevision(db, repo, sha);
    const plan = (a: string, b: string) => planFlows(db, repo, a, a, b);
    const deletion = await plan(base, head);
    assert.deepEqual(deletion.changes[0]?.via, [{ id: "F16", from: source, side: "base" }]);
    assert.deepEqual(
      deletion.selected.map((f) => f.id),
      ["F01", "F02", "F03", "F16"],
    );
    assert.deepEqual(
      (await plan(head, other)).selected.map((f) => f.id),
      ["F01", "F02", "F03", "F13"],
    );
    assert.deepEqual((await search(db, other, "quiz")).flows, ["F13"]);
    assert.deepEqual((await plan(other, global)).broadenedBy, ["global"]);
    const gap = await plan(global, unknown);
    assert.equal(gap.selected.length, 25);
    assert.deepEqual(gap.unmapped, ["src/new.ts"]);
    assert.equal(gap.excludedChanges, 1);
    assert.ok(!JSON.stringify(gap).includes(".env"));
    assert.equal((await plan(head, head)).selected.length, 3);
    const mixed = await plan(unknown, extra);
    assert.deepEqual(mixed.broadenedBy, ["global", "unmapped"]);
    assert.deepEqual(mixed.unmapped, ["src/lib/new.ts"]);
    assert.match(mixed.next, /mapping.*revision/);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
