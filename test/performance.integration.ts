import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { test } from "node:test";
import { startRun } from "../src/accounting.ts";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";

test("telemetry.costs reports exact head and PR totals at 100 and 10,000 attempts", async (t) => {
  const db = await connect(loadConfig(), "app");
  const pr = randomInt(1_000_000_000, 2_000_000_000);
  const headSha = randomBytes(20).toString("hex");
  try {
    const version = await db.query("SHOW server_version");
    t.diagnostic(
      `Node ${process.version} ${process.platform}/${process.arch}, PostgreSQL ${version.rows[0].server_version} on loopback`,
    );
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try {
      assert.equal(
        (await db.query("SELECT 1 FROM telemetry.runs WHERE pr=$1 LIMIT 1", [pr])).rowCount,
        0,
      );
      const runId = await startRun(db, { kind: "review", pr, headSha });
      let previous = 0;
      for (const [count, total] of [
        [100, "0.200"],
        [10_000, "20.000"],
      ] as const) {
        await db.query(
          `WITH batch AS MATERIALIZED (
             SELECT gen_random_uuid() AS id, n FROM generate_series(1, $2::int) AS n
           ), inserted AS (
             INSERT INTO telemetry.attempts(id,run_id,stage,outcome,elapsed_ms,estimated_usd,pricing_version)
             SELECT id,$1,'review','succeeded',1,0.001,'fixture' FROM batch RETURNING id
           )
           INSERT INTO telemetry.receipts(attempt_id,reconciled_usd)
           SELECT id,0.003 FROM inserted JOIN batch USING (id) WHERE n % 2 = 0`,
          [runId, count - previous],
        );
        previous = count;
        const expected = {
          kind: "review",
          pr,
          attempts: String(count),
          estimated: String(count / 2),
          reconciled: String(count / 2),
          unknown: "0",
          total_usd: total,
        };
        const samples = [];
        for (let i = 0; i < 6; i++) {
          const start = performance.now();
          const { rows } = await db.query(
            "SELECT * FROM telemetry.costs WHERE pr=$1 ORDER BY head_sha",
            [pr],
          );
          const elapsed = performance.now() - start;
          assert.deepEqual(rows, [
            { ...expected, head_sha: headSha },
            { ...expected, head_sha: null },
          ]);
          if (i > 0) samples.push(elapsed.toFixed(2));
        }
        t.diagnostic(
          `${count} attempts: query round trips (ms) after one warmup: ${samples.join(", ")}`,
        );
      }
    } finally {
      await db.query("ROLLBACK");
    }
    assert.equal(
      (await db.query("SELECT 1 FROM telemetry.runs WHERE pr=$1 AND head_sha=$2", [pr, headSha]))
        .rowCount,
      0,
    );
  } finally {
    await db.end();
  }
});
