import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { prepare } from "../src/index/commands.ts";
import { LandingGit } from "../src/index/git.ts";
import { buildRevision } from "../src/index/revision.ts";
import { landing } from "./landing.ts";

test("a failed local build leaves prior results intact and search explains how to retry", async (t) => {
  const { root, repo, commit } = landing(t);
  const base = commit({ "src/catalog.ts": "export const catalogTitle = 'catalog';" });
  const head = commit({ "src/course.ts": "export const courseTitle = 'course';" });
  const db = await connect(loadConfig(), "app");
  async function lookup(sha: string, term: string) {
    const result = await prepare("search", [sha, term])(db);
    assert.ok("results" in result);
    return result;
  }
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, base);
    const original = await lookup(base, "catalogTitle");
    assert.equal(original.results[0]?.path, "src/catalog.ts");

    // Model a per-revision rollback without committing the earlier fixture to the shared database.
    await db.query("SAVEPOINT indexing_head");
    const unavailable = new LandingGit(join(root, "unavailable"));
    await assert.rejects(
      buildRevision(db, unavailable, head),
      /Check the repository and pinned revisions/,
    );
    await db.query("ROLLBACK TO SAVEPOINT indexing_head");
    await assert.rejects(
      lookup(head, "courseTitle"),
      new RegExp(`npm run index -- ${head} and retry`),
    );
    assert.deepEqual(await lookup(base, "catalogTitle"), original);

    await buildRevision(db, repo, head);
    const recovered = await lookup(head, "courseTitle");
    assert.equal(recovered.mode, "local");
    assert.equal(recovered.results[0]?.path, "src/course.ts");
    const miss = await lookup(head, "absentTerm");
    assert.deepEqual(miss.results, []);
    assert.match(miss.hint ?? "", /No matches.*exact path, symbol or fewer words/);
    assert.deepEqual(await lookup(base, "catalogTitle"), original);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
