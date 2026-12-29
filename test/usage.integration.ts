import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { recordAttempt, startRun } from "../src/accounting.ts";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";

test("sandbox meters round trip; invalid usage and blank IDs are rejected", async () => {
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    const runId = await startRun(db, { kind: "snapshot" });
    const attempt = {
      id: randomUUID(),
      runId,
      stage: "qa",
      outcome: "succeeded",
      elapsedMs: 10,
    } as const;
    const other = { egress: { quantity: 2048, unit: "bytes" } };
    await recordAttempt(db, { ...attempt, sandbox: { cpuMs: 5, other } });
    const result = await db.query(
      "SELECT other_usage, cpu_ms FROM telemetry.attempts WHERE id=$1",
      [attempt.id],
    );
    assert.deepEqual(result.rows, [{ other_usage: other, cpu_ms: "5" }]);
    for (const invalid of [
      { sandbox: { other: { egress: { quantity: -1, unit: "bytes" } } } },
      { sandbox: { other: { egress: { quantity: 0, unit: " " } } } },
      { usage: { model: "\t" } },
      { estimate: { usd: "0.1", pricingVersion: "\n" } },
    ]) {
      await db.query("SAVEPOINT probe");
      await assert.rejects(recordAttempt(db, { ...attempt, id: randomUUID(), ...invalid }), {
        code: "23514",
      });
      await db.query("ROLLBACK TO probe");
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
