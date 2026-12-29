import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { recordAttempt, startRun } from "../src/accounting.ts";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";

test("local QA and model charges share a head without entering PR totals", async (t) => {
  const db = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
  });
  await db.query("BEGIN");
  const headSha = randomBytes(20).toString("hex");
  const pr = 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
  const qa = await startRun(db, { kind: "local_review", headSha });
  const model = await startRun(db, { kind: "local_review", headSha });
  const review = await startRun(db, { kind: "review", pr, headSha });
  await db.query("INSERT INTO review.qa_jobs(id,fingerprint,scope) VALUES ($1,$2,$3)", [
    qa,
    randomBytes(32).toString("hex"),
    { head: headSha },
  ]);
  await db.query("INSERT INTO review.qa_reports(id,result) VALUES ($1,$2)", [
    qa,
    { status: "pass" },
  ]);
  for (const runId of [qa, model, review]) {
    await recordAttempt(db, {
      id: randomUUID(),
      runId,
      stage: runId === qa ? "qa" : "discover",
      outcome: "succeeded",
      elapsedMs: 1,
      estimate: { usd: "0.01", pricingVersion: "fixture" },
    });
  }
  const { rows } = await db.query(
    `SELECT kind,pr,head_sha,total_usd FROM telemetry.costs
     WHERE head_sha=$1 OR pr=$2 ORDER BY kind,head_sha`,
    [headSha, pr],
  );
  assert.deepEqual(rows, [
    { kind: "local_review", pr: null, head_sha: headSha, total_usd: "0.02" },
    { kind: "review", pr, head_sha: headSha, total_usd: "0.01" },
    { kind: "review", pr, head_sha: null, total_usd: "0.01" },
  ]);
  const invalid: [string, number | null, string | null][] = [
    ["local_review", null, null],
    ["local_review", pr, headSha],
    ["review", null, headSha],
    ["snapshot", null, headSha],
  ];
  for (const values of invalid) {
    await db.query("SAVEPOINT invalid_scope");
    await assert.rejects(
      db.query("INSERT INTO telemetry.runs(kind,pr,head_sha) VALUES ($1,$2,$3)", values),
      { code: "23514" },
    );
    await db.query("ROLLBACK TO invalid_scope");
  }
});
