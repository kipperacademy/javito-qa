import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { transaction } from "../db.ts";
import type { LandingGit } from "./git.ts";
import { chunkLimit, parseFile } from "./parse.ts";
import { sanitize, sanitizeSource } from "./privacy.ts";

// Bump for changes to parsing, source selection, sanitization or resolution.
const PARSER = "landing-v17";
export const revision = (sha: string) => `${PARSER}:${sha}`;
const hash = (...parts: string[]) =>
  createHash("sha256")
    .update(JSON.stringify([PARSER, ...parts]))
    .digest("hex");

interface FileRow {
  id: string;
  path: string;
  blob: string;
  imports: string[];
  skipped: boolean;
}
type Chunk = Awaited<ReturnType<typeof parseFile>>["chunks"][number];

const substitutes: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".jsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".astro", ".css"];
const extensionless = [...extensions, ...extensions.map((s) => `/index${s}`)];

function resolveImport(file: string, spec: string, paths: Map<string, string>) {
  if (!/^\.\.?\//.test(spec)) return;
  const path = posix.join(posix.dirname(file), spec.split(/[?#]/)[0] ?? "");
  const exact = paths.get(path);
  if (exact) return exact;
  // A missing explicit JS file can refer to its TypeScript source, but
  // never to a same-stem stylesheet, unrelated module format or directory.
  // A dotted basename such as schema.test may still omit its source extension.
  const suffix = posix.extname(path);
  const ext = extensions.includes(suffix) ? suffix : "";
  const stem = ext ? path.slice(0, -ext.length) : path;
  const candidates = ext ? (substitutes[ext] ?? []) : extensionless;
  for (const candidate of candidates) {
    const id = paths.get(stem + candidate);
    if (id) return id;
  }
}

async function saveFiles(
  db: Client,
  files: FileRow[],
  chunks: (Chunk & { file: string; ordinal: number; digest: string })[],
) {
  // Consistent order prevents opposite lock acquisition for overlapping heads.
  await db.query(
    `INSERT INTO "index".files
    SELECT id,path,blob,imports,skipped FROM jsonb_to_recordset($1)
    AS f(id text,path text,blob text,imports text[],skipped boolean)
    ORDER BY id ON CONFLICT DO NOTHING`,
    [JSON.stringify(files)],
  );
  await db.query(
    `INSERT INTO "index".chunks(file_id,ordinal,kind,symbol,first_line,last_line,body,digest)
    SELECT file,ordinal,kind,symbol,start_line,last_line,body,digest
    FROM jsonb_to_recordset($1)
    AS c(file text,ordinal int,kind text,symbol text,start_line int,last_line int,body text,digest text)
    ORDER BY file,ordinal ON CONFLICT DO NOTHING`,
    [
      JSON.stringify(
        chunks.map((c) => ({
          file: c.file,
          ordinal: c.ordinal,
          kind: c.kind,
          symbol: c.symbol,
          start_line: c.start,
          last_line: c.end,
          body: c.text,
          digest: c.digest,
        })),
      ),
    ],
  );
}

async function manifest(db: Client, sha: string) {
  const { rows } = await db.query<Pick<FileRow, "path" | "blob" | "skipped">>(
    `SELECT f.path,f.blob,f.skipped FROM "index".manifest m
    JOIN "index".files f ON m.file_id=f.id WHERE revision=$1 ORDER BY path`,
    [revision(sha)],
  );
  return rows;
}

// Local reviews need only the parser-specific snapshots, never embedding vectors.
export async function ensureIndexed(
  db: Client,
  git: LandingGit,
  base: string,
  head: string,
  signal?: AbortSignal,
) {
  const pins = [...new Set([base, head])];
  const { rows } = await db.query<{ revision: string }>(
    'SELECT revision FROM "index".revisions WHERE revision=ANY($1)',
    [pins.map(revision)],
  );
  for (const sha of pins) {
    if (rows.some((row) => row.revision === revision(sha))) continue;
    const check = () => {
      if (signal?.aborted) throw new SetupError("Local indexing cancelled. No provider called.");
    };
    check();
    console.error(`Indexing ${sha} locally…`);
    const build = async () => {
      await buildRevision(db, git, sha);
      check();
    };
    // Never commit a caller's transaction. A failed build must also remove its
    // revision marker if the caller catches the error and continues.
    if (db.getTransactionStatus() === "T") {
      await db.query("SAVEPOINT local_index");
      try {
        await build();
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT local_index");
        throw error;
      } finally {
        await db.query("RELEASE SAVEPOINT local_index");
      }
    } else {
      await transaction(db, build);
    }
  }
}

// Caller holds a transaction per revision. A competing writer sees the entire
// committed snapshot or takes over after rollback, never an in-progress one.
export async function buildRevision(db: Client, git: LandingGit, sha: string) {
  const rev = revision(sha);
  const fresh = await db.query(
    `INSERT INTO "index".revisions(revision,sha,parser)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [rev, sha, PARSER],
  );
  let parsed = 0;
  let total = 0;
  if (fresh.rowCount) {
    const files = Array.from(git.manifest(sha), ([path, blob]) => ({
      path,
      blob,
      id: hash(path, blob),
    }));
    if (files.length > 5000)
      throw new SetupError(
        "Too many eligible paths (limit 5,000). Inspect the pinned tree before retrying.",
      );
    const paths = new Map(files.map((f) => [f.path, f.id]));
    const { rows: known } = await db.query<FileRow>(
      `SELECT * FROM "index".files WHERE id=ANY($1)`,
      [Array.from(paths.values())],
    );
    const cached = new Set(known.map((f) => f.id));
    if (cached.size) {
      const { rows } = await db.query(
        'SELECT count(*)::int AS count FROM "index".chunks WHERE file_id=ANY($1)',
        [Array.from(cached)],
      );
      total = rows[0].count;
      if (total > chunkLimit)
        throw new SetupError(
          "Revision exceeds 50,000 chunks. Inspect the pinned tree before retrying.",
        );
    }
    const missing = files.filter((f) => !cached.has(f.id));
    const blobs = git.blobs([...new Set(missing.map((f) => f.blob))]);
    const added: FileRow[] = [];
    let bytes = 0;
    const chunks: (Chunk & { file: string; ordinal: number; digest: string })[] = [];
    for (const f of missing) {
      const raw = blobs.get(f.blob);
      const file = { ...f, imports: [] as string[], skipped: true };
      added.push(file);
      if (raw === undefined) continue;
      bytes += Buffer.byteLength(raw);
      if (bytes > 32 * 1024 * 1024)
        throw new SetupError(
          "Too much new source for one revision. Inspect the pinned tree before retrying.",
        );
      try {
        const result = await parseFile(
          f.path,
          f.path === "content/published.json" ? raw : sanitizeSource(f.path, raw),
          chunkLimit - total - chunks.length,
        );
        file.imports = result.imports.map((name) => sanitize(name));
        file.skipped = result.chunks.length === 0;
        parsed++;
        for (const [ordinal, chunk] of result.chunks.entries()) {
          const text = sanitize(chunk.text);
          if (text.trim())
            chunks.push({
              ...chunk,
              file: f.id,
              ordinal,
              text,
              digest: hash(text),
            });
        }
      } catch (error) {
        if (error instanceof SetupError) throw error;
        throw new SetupError(
          "Source parsing failed. Check the pinned revision and retry; no partial revision was saved.",
        );
      }
    }
    total += chunks.length;
    if (added.length) await saveFiles(db, added, chunks);
    await db.query(`INSERT INTO "index".manifest SELECT $1,unnest($2::text[])`, [
      rev,
      Array.from(paths.values()),
    ]);
    const edges = [];
    for (const file of [...known, ...added]) {
      for (const spec of file.imports) {
        const dependency = resolveImport(file.path, spec, paths);
        if (dependency) edges.push({ importer: file.id, dependency });
      }
    }
    await db.query(
      `INSERT INTO "index".edges SELECT DISTINCT $1,importer,dependency
      FROM jsonb_to_recordset($2) AS e(importer text,dependency text)`,
      [rev, JSON.stringify(edges)],
    );
  } else {
    const { rows } = await db.query(
      `SELECT count(*)::int AS chunks FROM "index".manifest m
     JOIN "index".chunks c USING(file_id) WHERE revision=$1`,
      [rev],
    );
    total = rows[0].chunks;
  }
  const files = await manifest(db, sha);
  return {
    sha,
    files: files.length,
    parsed,
    skipped: files.filter((f) => f.skipped).map((f) => f.path),
    chunks: total,
    entries: files,
  };
}

type Entries = Awaited<ReturnType<typeof manifest>>;
export function overlay(base: Entries, head: Entries) {
  const before = new Map(base.map((f) => [f.path, f.blob]));
  const after = new Map(head.map((f) => [f.path, f.blob]));
  return {
    added: [...after.keys()].filter((p) => !before.has(p)),
    modified: [...after.keys()].filter((p) => before.has(p) && before.get(p) !== after.get(p)),
    deleted: [...before.keys()].filter((p) => !after.has(p)),
  };
}
