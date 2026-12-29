import { posix } from "node:path";
import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { type Flow, links } from "./flows.ts";
import { sanitize } from "./privacy.ts";
import { profile, type Scenario, scenarioSQL } from "./profiles.ts";
import { revision } from "./revision.ts";
import { modelVersion, queryVector } from "./semantic.ts";

interface Match {
  path: string;
  kind: string;
  symbol: string;
  start: number;
  end: number;
  text: string;
  reason: string;
}

export function validateSearch(sha: string, term: string) {
  if (!/^[0-9a-f]{40}$/.test(sha))
    throw new SetupError(
      "Expected indexed SHA: 40 lowercase hexadecimal characters. Run npm run index.",
    );
  const query = sanitize(term.trim());
  if (
    !query ||
    term.trim().startsWith("-") ||
    Buffer.byteLength(term.trim()) > 1024 ||
    Buffer.byteLength(query) > 1024 ||
    term.includes("\0")
  )
    throw new SetupError(
      "Expected search query: 1–1024 UTF-8 bytes, no leading hyphen, e.g. sharedPreference.",
    );
  return query;
}
export const emptyHint =
  "No searchable chunks. Check skipped paths and eligible sources in the pinned commit.";
export async function search(db: Client, sha: string, term: string, key?: string) {
  const query = validateSearch(sha, term);
  const rev = revision(sha);
  const found = await db.query<{ searchable: boolean; registry: Flow[]; scenario: Scenario }>(
    `SELECT ${scenarioSQL} AS scenario, (SELECT json_agg(k ORDER BY id) FROM knowledge.flows k) AS registry, EXISTS(SELECT FROM "index".manifest JOIN "index".chunks USING(file_id) WHERE revision=$1) AS searchable FROM "index".revisions r WHERE revision=$1`,
    [rev],
  );
  if (!found.rowCount)
    throw new SetupError(`Revision not indexed. Run npm run index -- ${sha} and retry.`);
  const mode = key ? "hybrid" : "local";
  if (!found.rows[0]?.searchable)
    return { sha, mode, flows: [], missingAnchors: [], results: [], hint: emptyHint };
  const seeds = await db.query<{ file_id: string; path: string }>(
    `SELECT file_id,path FROM "index".manifest m
    JOIN "index".files f ON f.id=m.file_id WHERE revision=$1 AND (path=$2 OR regexp_replace(path,'^.*/','')=$2 OR EXISTS(
      SELECT FROM "index".chunks c WHERE c.file_id=m.file_id AND lower(symbol)=lower($2)))`,
    [rev, query],
  );
  const mapped = profile(found.rows[0].registry ?? [], found.rows[0].scenario).filter((flow) =>
    seeds.rows.some((s) => links(flow, s.path)),
  );
  const anchors = [...new Set(mapped.flatMap((f) => [...f.contracts, ...f.tests]))];
  // Reserve the original consent evidence before admitting duplicate exact symbols.
  const consentSources = [
    found.rows[0].scenario === "legacy-entry"
      ? "src/modules/analytics/browser.ts"
      : "src/modules/analytics/shared-preference.ts",
    "src/components/Consent.astro",
  ];
  const consent = seeds.rows.some((s) => consentSources.includes(s.path))
    ? [
        ...consentSources,
        ...mapped
          .filter((f) => f.id === "F02" || f.id === "F03")
          .flatMap((f) => [...f.tests, ...f.contracts]),
      ]
    : [];
  const vector = key ? await queryVector(db, sha, query, key) : null;
  // Explore callers and callees up to two edges away. Scope before ranking:
  // e.g., an exact match on another head must not displace a local result.
  const { rows } = await db.query<Match>(
    `
    WITH RECURSIVE walk(id,depth) AS (
      SELECT unnest($3::text[]),0
      UNION
      SELECT CASE WHEN importer=id THEN dependency ELSE importer END, depth+1
      FROM walk JOIN "index".edges ON revision=$1 AND (importer=id OR dependency=id)
      WHERE depth<2
    ), nearby AS (SELECT id,min(depth) AS hops FROM walk GROUP BY id),
    hits AS (
      ${
        vector
          ? 'SELECT file_id,ordinal FROM "index".manifest JOIN "index".chunks USING(file_id) WHERE revision=$1'
          : `
      SELECT file_id,ordinal FROM "index".manifest JOIN "index".chunks USING(file_id)
      WHERE revision=$1 AND terms @@ plainto_tsquery('simple',$2)
      UNION
      SELECT file_id,ordinal FROM "index".manifest m JOIN "index".chunks USING(file_id)
      JOIN "index".files f ON f.id=file_id
      WHERE revision=$1 AND (file_id IN (SELECT id FROM nearby) OR path=ANY($4))`
      }
    ), candidates AS (
      SELECT path,kind,symbol,first_line AS start,last_line AS end_line,body,c.digest,ordinal,
        CASE WHEN path=$2 OR regexp_replace(path,'^.*/','')=$2 OR lower(symbol)=lower($2) THEN 'exact'
          WHEN path=ANY($4) THEN 'flow'
          WHEN hops>0 THEN 'dependency'
          WHEN terms @@ q THEN 'text' ELSE 'semantic' END AS reason,
        (CASE WHEN lower(symbol)=lower($2) THEN 12 WHEN path=$2 OR regexp_replace(path,'^.*/','')=$2 THEN (CASE WHEN kind='import' THEN 9 ELSE 10 END)
          WHEN path=ANY($4) THEN 8 WHEN hops>0 THEN 4-hops ELSE 0 END)
          + (CASE WHEN (path=$2 OR regexp_replace(path,'^.*/','')=$2) AND lower(symbol)=$7 THEN 1 ELSE 0 END)
          + (CASE WHEN kind='test' THEN 0.25 WHEN kind='import' THEN -0.15 ELSE 0 END)
          + ts_rank_cd(terms,q,32) + coalesce(1-(embedding <=> $5::vector),0) AS score
      FROM hits m JOIN "index".files f ON f.id=m.file_id
      JOIN "index".chunks c USING(file_id,ordinal)
      LEFT JOIN nearby n ON n.id=m.file_id
      LEFT JOIN "index".vectors v ON $5::vector IS NOT NULL AND v.digest=c.digest AND v.model=$6
      CROSS JOIN plainto_tsquery('simple',$2) q
      WHERE (NOT (path=ANY($4) AND path LIKE 'tests/%') OR kind='test'
        OR path=$2 OR regexp_replace(path,'^.*/','')=$2 OR lower(symbol)=lower($2))
        AND (path=$2 OR regexp_replace(path,'^.*/','')=$2 OR lower(symbol)=lower($2) OR hops>0 OR path=ANY($4) OR terms @@ q OR embedding IS NOT NULL)
    ), unique_hits AS (
      SELECT DISTINCT ON (path,digest) * FROM candidates ORDER BY path,digest,score DESC,ordinal
    ), ranked AS (
      SELECT *,row_number() OVER(PARTITION BY path ORDER BY
        (path=ANY($8) AND path LIKE 'tests/%' AND kind='test') DESC,score DESC,ordinal) AS priority
      FROM unique_hits
    )
    SELECT path,kind,symbol,start,end_line AS "end",body AS text,reason FROM ranked
    WHERE priority<=2 ORDER BY (priority=1 AND path=ANY($8)) DESC,(priority=1 OR reason='exact') DESC,score DESC,path,ordinal LIMIT 12`,
    [
      rev,
      query,
      seeds.rows.map((s) => s.file_id),
      anchors,
      vector,
      modelVersion,
      posix.parse(query).name.replace(/[-_]/g, "").toLowerCase(),
      consent,
    ],
  );
  const results = rows.map((row) => ({ ...row, sha, module: posix.dirname(row.path) }));
  return {
    sha,
    mode,
    flows: mapped.map((f) => f.id),
    missingAnchors: anchors.filter(
      (p) => !rows.some((r) => r.path === p && (!p.startsWith("tests/") || r.kind === "test")),
    ),
    results,
    ...(!results.length ? { hint: "No matches. Try an exact path, symbol or fewer words." } : {}),
  };
}
