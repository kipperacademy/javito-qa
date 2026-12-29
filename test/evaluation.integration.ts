import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { inspectInTransaction, recordInTransaction } from "../src/evaluation/history.ts";
import { readInput } from "../src/evaluation/input.ts";

test("approval freezes history, excludes rerolls and blocks a new critical miss", async () => {
  const db = await connect(loadConfig(), "admin");
  try {
    await db.query("BEGIN");
    const input = readInput("test/fixtures/martian.json");
    input.dataset = randomBytes(32).toString("hex");
    input.origin = "internal";
    input.mode = "full";
    assert.equal(input.suite, "martian");
    const current = await db.query(
      "SELECT reviewer FROM evaluation.accepted WHERE suite='martian' ORDER BY position DESC LIMIT 1",
    );
    input.reviewer = current.rows[0]?.reviewer ?? input.reviewer;
    const base = await recordInTransaction(db, input);
    assert.equal(base.score, 0.5);
    assert.equal(base.comparison.mean, null);
    const repeat = await recordInTransaction(db, input);
    await assert.rejects(inspectInTransaction(db, repeat.id, true), /Repeat excluded/);
    assert.equal((await inspectInTransaction(db, base.id, true)).accepted, true);
    const pending = await recordInTransaction(db, {
      ...input,
      reviewer: { ...input.reviewer, version: `pending-${input.dataset}` },
    });
    const changed = { ...input, engine: `other-${input.dataset}` };
    await assert.rejects(
      recordInTransaction(db, {
        ...changed,
        reviewer: { ...input.reviewer, model: `different-${input.dataset}` },
      }),
      /rerun the approved reviewer/,
    );
    const calibrated = await recordInTransaction(db, changed);
    assert.equal(calibrated.comparison.sample, 0);
    await inspectInTransaction(db, calibrated.id, true);
    const stale = await recordInTransaction(db, {
      ...changed,
      reviewer: { ...input.reviewer, version: `stale-${input.dataset}` },
    });
    const winner = await recordInTransaction(db, {
      ...changed,
      reviewer: { ...input.reviewer, version: `winner-${input.dataset}` },
    });
    await inspectInTransaction(db, winner.id, true);
    await assert.rejects(inspectInTransaction(db, stale.id, true), /Baseline changed/);
    const originalSeries = await inspectInTransaction(db, pending.id, false);
    assert.equal(originalSeries.canAccept, true);
    assert.equal(originalSeries.comparison.approved?.id, base.id);
    assert.match(originalSeries.next ?? "", /calibration/);
    input.reviewer.version = `v2-${input.dataset}`;
    input.cases[0]?.issues.splice(0, 1);
    const candidate = await recordInTransaction(db, input);
    assert.equal(candidate.comparison.sample, 1);
    assert.equal(candidate.comparison.vsMeanPP, -50);
    assert.equal(candidate.comparison.investigate, true);
    assert.equal(candidate.comparison.hold, true);
    await assert.rejects(inspectInTransaction(db, candidate.id, true), /critical misses/);
    assert.equal((await inspectInTransaction(db, base.id, false)).comparison.sample, 0);
    assert.equal(
      (await db.query("SELECT metric FROM evaluation.runs WHERE id=$1", [base.id])).rows[0].metric,
      "core-f1-v1",
    );
    await db.query("UPDATE evaluation.runs SET metric='legacy-v0' WHERE id=$1", [base.id]);
    await assert.rejects(inspectInTransaction(db, base.id, true), /legacy-v0/);
    assert.deepEqual(
      (
        await db.query(
          "SELECT kind,outcome FROM telemetry.runs JOIN telemetry.attempts ON run_id=runs.id WHERE runs.id=$1",
          [base.id],
        )
      ).rows,
      [{ kind: "evaluation", outcome: "succeeded" }],
    );
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("app can submit, not choose first-attempt ordering or approve", async () => {
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    const run = await recordInTransaction(db, readInput("test/fixtures/martian.json"));
    assert.equal(run.metric, "core-f1-v1");
    for (const sql of [
      "INSERT INTO evaluation.accepted DEFAULT VALUES",
      "INSERT INTO evaluation.runs(ordinal) OVERRIDING SYSTEM VALUE VALUES (-1)",
    ]) {
      await db.query("SAVEPOINT denied");
      await assert.rejects(db.query(sql), { code: "42501" });
      await db.query("ROLLBACK TO SAVEPOINT denied");
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
