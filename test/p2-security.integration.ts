import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";

test("app can read and append all index tables but cannot change history or create objects", async () => {
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    const schema = await db.query(`SELECT current_user AS role,
      has_schema_privilege('index','USAGE') AS usable,
      has_schema_privilege('index','CREATE') AS writable`);
    assert.deepEqual(schema.rows, [{ role: "sentinela_app", usable: true, writable: false }]);
    const { rows } = await db.query(`SELECT relname,
      has_table_privilege(oid,'SELECT') AS readable,
      has_table_privilege(oid,'INSERT') AS appendable,
      has_table_privilege(oid,'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege(oid,'UPDATE,REFERENCES') AS mutable
      FROM pg_class WHERE relnamespace='index'::regnamespace AND relkind IN ('r','p')
      ORDER BY relname`);
    assert.deepEqual(
      rows,
      ["chunks", "edges", "files", "manifest", "revisions", "vectors"].map((relname) => ({
        relname,
        readable: true,
        appendable: true,
        mutable: false,
      })),
    );
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
