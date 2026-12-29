import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { planFlows } from "../src/index/flows.ts";
import { buildRevision } from "../src/index/revision.ts";
import { landing } from "./landing.ts";

test("concurrent sibling plans resolve shared cached importers against each pinned tree", async (t) => {
  const { repo, git, commit } = landing(t);
  const quiz = "src/modules/quizzes/entry.ts";
  const material = "src/modules/materials/entry.ts";
  const js = "src/lib/choice.js";
  const ts = "src/lib/choice.ts";
  const base = commit({
    [quiz]: "import '../../lib/choice';",
    [material]: "import '../../lib/choice.js';",
    [js]: "export const original = true;",
  });
  const target = commit({ "src/styles/global.css": "body {color:red}" });
  git("switch", "-q", "-c", "quiz", base);
  const added = { [ts]: "export const preferred = true;" };
  const first = commit(added);
  git("switch", "-q", "-c", "both", base);
  const second = commit({ ...added, [js]: "export const original = false;" });

  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, base);
    assert.equal((await buildRevision(db, repo, first)).parsed, 1);
    assert.equal((await buildRevision(db, repo, second)).parsed, 1);
    await db.query("SET TRANSACTION READ ONLY");
    // Keep both heads visible: transaction isolation must not mask a missing revision filter.
    const plan = (head: string) => planFlows(db, repo, target, repo.mergeBase(target, head), head);
    const [one, two] = await Promise.all([plan(first), plan(second)]);
    assert.deepEqual([one.base, one.head, two.base, two.head], [base, first, base, second]);
    assert.deepEqual(
      one.selected.map((f) => f.id),
      ["F01", "F02", "F03", "F13"],
    );
    assert.deepEqual(
      two.selected.map((f) => f.id),
      ["F01", "F02", "F03", "F13", "F15"],
    );
    const preferred = [{ id: "F13", from: quiz, side: "head" }];
    assert.deepEqual(
      one.changes.map((c) => [c.path, c.via]),
      [[ts, preferred]],
    );
    assert.deepEqual(
      two.changes.map((c) => [c.path, c.via]),
      [
        [
          js,
          [
            { id: "F13", from: quiz, side: "base" },
            { id: "F15", from: material, side: "head" },
          ],
        ],
        [ts, preferred],
      ],
    );
    assert.deepEqual(await plan(first), one);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
