import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { revision } from "./revision.ts";
import { EMBEDDING_MODEL, embed } from "./vectors.ts";

// Changing the transport to AI Gateway does not change the vector space.
export const modelVersion = `${EMBEDDING_MODEL}:1536:v1`;

// Exclude cache hits before gathering source. A partial fill is resumable;
// provider usage and successful batches survive a subsequent provider failure.
async function pending(db: Client, sha: string) {
  return (
    await db.query<{ digest: string; body: string }>(
      `
    SELECT DISTINCT ON (c.digest) c.digest,body
    FROM "index".manifest m JOIN "index".chunks c USING(file_id)
    LEFT JOIN "index".vectors v ON v.digest=c.digest AND v.model=$2
    WHERE m.revision=$1 AND v.digest IS NULL ORDER BY digest`,
      [revision(sha), modelVersion],
    )
  ).rows;
}

export async function fillVectors(db: Client, sha: string, key: string) {
  // Session lock, not an open transaction across requests. Don't queue a
  // second paid job behind a long-running fill.
  const lock = await db.query("SELECT pg_try_advisory_lock(7137252) AS acquired");
  if (!lock.rows[0].acquired)
    throw new SetupError("Embedding index busy. Retry --embed when the current fill finishes.");
  try {
    const rows = await pending(db, sha);
    for (let i = 0; i < rows.length; i += 48) {
      const batch = rows.slice(i, i + 48);
      const vectors = await embed(
        db,
        batch.map((r) => r.body),
        key,
      );
      await db.query(
        `INSERT INTO "index".vectors
        SELECT digest,$1,embedding::vector FROM unnest($2::text[],$3::text[]) AS b(digest,embedding)
        ON CONFLICT DO NOTHING`,
        [modelVersion, batch.map((r) => r.digest), vectors.map((v) => JSON.stringify(v))],
      );
    }
    return rows.length;
  } finally {
    await db.query("SELECT pg_advisory_unlock(7137252)");
  }
}

export async function queryVector(db: Client, sha: string, query: string, key: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM "index".manifest m JOIN "index".chunks c USING(file_id)
    WHERE revision=$1 AND NOT EXISTS(SELECT FROM "index".vectors v WHERE v.digest=c.digest AND v.model=$2) LIMIT 1`,
    [revision(sha), modelVersion],
  );
  if (rowCount)
    throw new SetupError(
      `Incomplete vectors. Run npm run index -- ${sha} --embed first, or search without --embed.`,
    );
  const [vector] = await embed(db, [query], key);
  return JSON.stringify(vector);
}
