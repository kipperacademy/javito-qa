import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { Client } from "pg";
import { SetupError } from "./config.ts";
import { transaction } from "./db.ts";

export function migrations(directory = new URL("../db/migrations/", import.meta.url)) {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (files.length === 0) throw new SetupError("Missing SQL migrations. Restore db/migrations/.");
  return files.map((name, index) => {
    if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(name) || Number(name.slice(0, 3)) !== index + 1) {
      throw new SetupError("Expected consecutive SQL migrations starting at 001_name.sql.");
    }
    const sql = readFileSync(new URL(name, directory), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

export async function migrate(client: Client, files = migrations()) {
  return transaction(client, async () => {
    await client.query("SELECT pg_advisory_xact_lock(7137251)");
    await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ name: string; checksum: string }>(
      "SELECT name, checksum FROM public.schema_migrations ORDER BY name",
    );
    for (const [i, row] of rows.entries()) {
      if (files[i]?.name !== row.name || files[i]?.checksum !== row.checksum) {
        throw new SetupError(
          "Migration history mismatch. Restore applied files unchanged and append a new migration.",
        );
      }
    }
    const pending = files.slice(rows.length);
    if (pending.length) {
      // A stored-column rewrite (007) can outlast a normal app query. Bound
      // the wait for a busy table independently and reset both at transaction end.
      await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5min'");
    }
    for (const file of pending) {
      await client.query(file.sql);
      await client.query("INSERT INTO public.schema_migrations(name,checksum) VALUES ($1,$2)", [
        file.name,
        file.checksum,
      ]);
    }
    return pending.length;
  });
}
