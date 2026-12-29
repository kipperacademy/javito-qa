import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";

test("runtime cannot rewrite history or administer the database", async () => {
  const client = await connect(loadConfig(), "app");
  try {
    await client.query("BEGIN");
    for (const sql of [
      "SELECT * FROM public.schema_migrations LIMIT 0",
      "CREATE TABLE telemetry.forbidden_probe (id integer)",
      "UPDATE telemetry.attempts SET outcome='failed' WHERE false",
      "DELETE FROM telemetry.receipts WHERE false",
      "DELETE FROM telemetry.runs WHERE false",
    ]) {
      await client.query("SAVEPOINT probe");
      await assert.rejects(client.query(sql), { code: "42501" });
      await client.query("ROLLBACK TO probe");
    }
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});
