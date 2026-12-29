import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { planFlows } from "../src/index/flows.ts";
import { buildRevision } from "../src/index/revision.ts";
import { landing } from "./landing.ts";

test("planFlows counts both ends of an unchanged rename and an executable-bit-only edit", async (t) => {
  const { repo, commit, git, put } = landing(t);
  const oldPath = "src/modules/materials/display.ts";
  const newPath = "src/modules/quizzes/display.ts";
  const script = "scripts/ci/bundle-budget.ts";
  const source = "export const display = true;";
  const base = commit({ [oldPath]: source, [script]: "export const budget = 100;" });
  commit({ [oldPath]: null, [newPath]: source });
  git("update-index", "--chmod=+x", script);
  git("commit", "-qm", "change script mode only");
  const head = git("rev-parse", "HEAD");
  put("src/styles/global.css", "body { color: red; }");
  git("add", "src/styles/global.css");

  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, base);
    await buildRevision(db, repo, head);
    await db.query("SET TRANSACTION READ ONLY");
    const plan = await planFlows(db, repo, base, base, head);
    assert.deepEqual(
      plan.changes.map((c) => [c.path, c.status, c.direct]),
      [
        [script, "M", ["F24"]],
        [oldPath, "D", ["F15"]],
        [newPath, "A", ["F13"]],
      ],
    );
    assert.deepEqual(plan.broadenedBy, []);
    assert.deepEqual(
      plan.selected.map((f) => f.id),
      ["F01", "F02", "F03", "F13", "F15", "F24"],
    );
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
