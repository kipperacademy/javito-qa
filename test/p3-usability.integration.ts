import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { prepare } from "../src/index/commands.ts";
import { LandingGit } from "../src/index/git.ts";
import { buildRevision } from "../src/index/revision.ts";
import { landing } from "./landing.ts";

test("flows distinguishes invalid Git objects from an unindexed head and preserves plans on retry", async (t) => {
  const { repo, commit, git } = landing(t);
  const path = "src/modules/materials/catalog.ts";
  const base = commit({ [path]: "export const count = 1;" });
  const head = commit({ [path]: "export const count = 2;" });
  const tree = git("rev-parse", "HEAD^{tree}");

  // Bind the CLI's Git reads to the disposable repository, not the operator's clone.
  t.mock.method(LandingGit.prototype, "pin", repo.pin.bind(repo));
  t.mock.method(LandingGit.prototype, "mergeBase", repo.mergeBase.bind(repo));
  t.mock.method(LandingGit.prototype, "changes", repo.changes.bind(repo));
  const db = await connect(loadConfig(), "app");
  const plan = (ref: string, sha: string) => prepare("flows", [ref, sha])(db);
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, base);
    const prior = await plan(base, base);
    assert.throws(() => plan(tree, head), /Cannot resolve TARGET_SHA.*available locally/);
    assert.throws(() => plan(base, "0".repeat(40)), /Cannot resolve HEAD_SHA.*available locally/);
    await assert.rejects(plan(base, head), {
      message: `Revision ${head} not indexed. Run npm run index -- ${base} ${head} and retry.`,
    });
    assert.deepEqual(await plan(base, base), prior);

    await buildRevision(db, repo, head);
    const recovered = await plan(base, head);
    assert.ok("selected" in recovered);
    assert.deepEqual([recovered.target, recovered.base, recovered.head], [base, base, head]);
    assert.deepEqual(
      recovered.selected.map((flow) => flow.id),
      ["F01", "F02", "F03", "F15"],
    );
    assert.deepEqual(await plan(base, head), recovered);
    assert.deepEqual(await plan(base, base), prior);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
