import assert from "node:assert/strict";
import { test } from "node:test";
import type { Client } from "pg";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { buildRevision } from "../src/index/revision.ts";
import { search } from "../src/index/search.ts";
import { landing } from "./landing.ts";

async function withRollback(run: (db: Client) => Promise<void>) {
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await run(db);
  } finally {
    try {
      await db.query("ROLLBACK");
    } finally {
      await db.end();
    }
  }
}

test("concurrent sibling heads isolate replacements and deletion from each other and their base", async (t) => {
  const { repo, git, commit } = landing(t);
  const path = "src/choice.ts";
  const dependency = "src/option.ts";
  const choice = (marker: string) => `export const choice = '${marker}';`;
  const base = commit({
    [path]: `import './option';\n${choice("baseMarker")}`,
    [dependency]: "export const retainedOption = true;",
  });
  const keep = commit({ [path]: `import './option';\n${choice("keepMarker")}` });
  git("switch", "-q", "-c", "drop", base);
  const drop = commit({ [path]: choice("dropMarker"), [dependency]: null });

  async function check(db: Client, sha: string, marker: string) {
    const { results } = await search(db, sha, "choice");
    assert.deepEqual(
      results.map((r) => [r.sha, r.path, r.reason, r.text]),
      [
        [sha, path, "exact", choice(marker)],
        ...(sha === drop
          ? []
          : [[sha, dependency, "dependency", "export const retainedOption = true;"]]),
      ],
    );
    for (const term of ["baseMarker", "keepMarker", "dropMarker"]) {
      const hits = (await search(db, sha, term)).results;
      assert.deepEqual(
        hits.map((r) => r.text),
        term === marker ? [choice(marker)] : [],
      );
    }
    const options = await search(db, sha, "retainedOption");
    if (sha === drop) assert.deepEqual(options.results, []);
    else assert.equal(options.results[0]?.path, dependency);
  }

  await withRollback(async (first) => {
    await buildRevision(first, repo, base);
    await withRollback(async (second) => {
      // Only first inserts the shared file. Both writes must settle before either rollback.
      const builds = await Promise.allSettled([
        buildRevision(first, repo, keep),
        buildRevision(second, repo, drop),
      ]);
      for (const build of builds) if (build.status === "rejected") throw build.reason;
      await Promise.all([check(first, keep, "keepMarker"), check(second, drop, "dropMarker")]);
      await Promise.all([
        assert.rejects(search(first, drop, "choice"), /not indexed/),
        assert.rejects(search(second, keep, "choice"), /not indexed/),
      ]);
    });

    // Make both heads visible together so transaction isolation cannot mask a missing SHA filter.
    await buildRevision(first, repo, drop);
    await check(first, drop, "dropMarker");
    await check(first, keep, "keepMarker");
    await check(first, base, "baseMarker");
  });
});
