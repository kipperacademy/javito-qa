import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { reconcile, recordAttempt, startRun } from "../src/accounting.ts";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { migrate, migrations } from "../src/migrate.ts";

test("migrations replay safely and reject drift or a failed batch", async () => {
  const db = await connect(loadConfig(), "admin");
  try {
    assert.equal(await migrate(db), 0);
    const timeouts =
      "SELECT current_setting('statement_timeout'), current_setting('lock_timeout') AS lock_wait";
    const initial = (await db.query(timeouts)).rows;
    const files = migrations();
    await assert.rejects(migrate(db, files.slice(1)), /history mismatch/);
    await assert.rejects(
      migrate(db, [
        ...files,
        {
          name: "test",
          checksum: "test",
          sql: `CREATE TEMP TABLE rollback_probe(id integer);
              DO $$ BEGIN
                IF current_setting('statement_timeout')::interval <> interval '5 minutes'
                  OR current_setting('lock_timeout')::interval <> interval '5 seconds' THEN
                  RAISE EXCEPTION 'migration timeout policy missing';
                END IF;
              END $$;`,
        },
        {
          name: "test_fail",
          checksum: "test_fail",
          sql: "SELECT 1/0;",
        },
      ]),
      { code: "22012" },
    );
    assert.deepEqual((await db.query(timeouts)).rows, initial);
    assert.equal(
      (await db.query("SELECT to_regclass('pg_temp.rollback_probe') AS probe")).rows[0].probe,
      null,
    );
    assert.equal(await migrate(db), 0);
  } finally {
    await db.end();
  }
});

test("separate retries, receipts, heads and PR totals without treating unknown as free", async () => {
  const db = await connect(loadConfig(), "app");
  const pr = 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000);
  try {
    await db.query("BEGIN");
    const runId = await startRun(db, { kind: "review", pr, headSha: "a".repeat(40) });
    const first = {
      runId,
      id: randomUUID(),
      stage: "review",
      outcome: "failed",
      elapsedMs: 100,
      estimate: { usd: "0.002", pricingVersion: "fixture" },
    } as const;
    await recordAttempt(db, first);
    await recordAttempt(db, {
      ...first,
      id: randomUUID(),
      outcome: "succeeded",
      usage: { model: "fixture", cachedInput: 2 },
    });
    await reconcile(db, first.id, "0.001");
    const next = await startRun(db, { kind: "review", pr, headSha: "b".repeat(40) });
    await recordAttempt(db, {
      runId: next,
      id: randomUUID(),
      stage: "qa",
      outcome: "superseded",
      elapsedMs: 4,
    });
    const { rows } = await db.query(
      "SELECT attempts,estimated,reconciled,unknown,total_usd FROM telemetry.costs WHERE pr=$1 ORDER BY head_sha",
      [pr],
    );
    assert.deepEqual(rows, [
      { attempts: "2", estimated: "1", reconciled: "1", unknown: "0", total_usd: "0.003" },
      { attempts: "1", estimated: "0", reconciled: "0", unknown: "1", total_usd: null },
      { attempts: "3", estimated: "1", reconciled: "1", unknown: "1", total_usd: null },
    ]);
    await assert.rejects(recordAttempt(db, first), { code: "23505" });
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
