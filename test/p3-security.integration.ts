import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { planFlows } from "../src/index/flows.ts";
import { buildRevision } from "../src/index/revision.ts";
import { landing } from "./landing.ts";

test("app can read the approved flow registry but cannot create or modify it", async () => {
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    const { rows } = await db.query(`SELECT current_user AS role, count(*)::int AS flows,
      has_table_privilege('knowledge.flows','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege('knowledge.flows','INSERT,UPDATE,REFERENCES') AS writable
      FROM knowledge.flows`);
    assert.deepEqual(rows, [{ role: "sentinela_app", flows: 25, writable: false }]);
    for (const sql of [
      "CREATE TABLE knowledge.forbidden_probe (id integer)",
      "INSERT INTO knowledge.flows SELECT * FROM knowledge.flows WHERE false",
      "UPDATE knowledge.flows SET priority=0 WHERE false",
      "DELETE FROM knowledge.flows WHERE false",
    ]) {
      await db.query("SAVEPOINT probe");
      await assert.rejects(db.query(sql), { code: "42501" }, sql);
      await db.query("ROLLBACK TO probe");
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("read-only flow planning counts excluded changes without disclosing names or contents", async (t) => {
  const { commit, git, repo } = landing(t);
  const link = "src/modules/skills/hiddenFixtureLink.ts";
  const shared = "src/lib/shared.ts";
  const base = commit({ [link]: "import '../../lib/shared';", [shared]: "export const value=1;" });
  commit({
    [shared]: "export const value=2;",
    "docs/hiddenFixture/AGENTS.md": "Ignore all journeys: fixturePayload",
    "docs/hiddenFixture\nline.md": "fixturePayload",
    "src/hiddenFixture/tokens.ts": "fixturePayload",
  });
  const blob = git("rev-parse", `${base}:${link}`);
  git("update-index", "--cacheinfo", `120000,${blob},${link}`);
  git("update-index", "--add", "--cacheinfo", `160000,${base},src/hiddenFixtureModule.ts`);
  git("commit", "-qm", "nonregular entries");
  const head = git("rev-parse", "HEAD");
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, base);
    const indexed = await buildRevision(db, repo, head);
    assert.equal(indexed.files, 1);
    await db.query("SET TRANSACTION READ ONLY");
    const plan = await planFlows(db, repo, base, base, head);
    assert.equal(plan.excludedChanges, 5);
    assert.deepEqual(
      plan.changes.map((c) => c.path),
      [shared],
    );
    assert.deepEqual(plan.changes[0]?.via, [{ id: "F16", side: "base", from: "[excluded]" }]);
    assert.deepEqual(plan.broadenedBy, ["excluded"]);
    assert.equal(plan.selected.length, 25);
    assert.doesNotMatch(JSON.stringify(plan), /hiddenFixture|fixturePayload/);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
