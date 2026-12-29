import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { recordAttempt, startRun } from "../accounting.ts";
import { SetupError } from "../config.ts";
import { type Input, validate } from "./input.ts";
import { type Baseline, compare, type Score, score } from "./score.ts";

async function lockSeries(db: Client, result: Score) {
  const { suite, series } = result;
  // Two new protocols in the same suite must not both see a first-ever approval.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5))", [suite]);
  const positions = await db.query<{ position: string }>(
    "SELECT position FROM evaluation.accepted WHERE series=$1 ORDER BY position DESC LIMIT 1",
    [series],
  );
  return positions.rows[0]?.position ?? "0";
}

async function calibrationAdvice(db: Client, result: Score, latest: string, recorded: boolean) {
  if (latest !== "0" || summary(result)) return;
  const { rows } = await db.query<{ id: string; same: boolean }>(
    `SELECT id, reviewer = $2::jsonb AS same FROM evaluation.accepted
       WHERE suite = $1 ORDER BY position DESC LIMIT 1`,
    [result.suite, result.reviewer],
  );
  if (rows[0] && !rows[0].same)
    return `New series: rerun the approved reviewer with unchanged reviewer fields first (npm run evaluate -- show ${rows[0].id}). Record and accept that calibration ${recorded ? "then evaluate a new reviewer version; this observation will be stale." : "before recording this candidate."}`;
}

async function comparison(db: Client, result: Score, baseline: string) {
  const { rows } = await db.query<Baseline>(
    `SELECT id,version,score,CASE WHEN position=$2 THEN cases ELSE '[]'::jsonb END AS cases FROM evaluation.accepted
    WHERE series=$1 AND position <= $2 ORDER BY position DESC LIMIT 10`,
    [result.series, baseline],
  );
  return compare(result, rows);
}

export function summary(result: Score) {
  if (!result.complete)
    return "errors" in result && result.errors === 0
      ? "Incomplete: no eligible checks. Review exclusions and original/human outcomes before retrying. No score or approval."
      : "Incomplete: inspect errorChecks, restore missing evidence or correct infrastructure and retry. No score or approval.";
  if (result.origin !== "internal" || result.mode !== "full")
    return "Diagnostic only. Only complete internal full runs can enter accepted history.";
  return null;
}

async function report(db: Client, id: string, result: Score, baseline: string, latest: string) {
  const comparisonResult = await comparison(db, result, baseline);
  const { rows } = await db.query<{ first: string; accepted: string | null }>(
    `SELECT r.id AS first, a.id AS accepted FROM evaluation.runs r
    LEFT JOIN evaluation.accepted a ON a.series=r.series AND a.version=r.version
    WHERE r.series=$1 AND r.version=$2 AND r.complete ORDER BY r.ordinal LIMIT 1`,
    [result.series, result.reviewer.version],
  );
  const accepted = rows[0]?.accepted === id;
  let next = summary(result);
  if (!next && !accepted) {
    if (rows[0]?.first !== id)
      next = `Repeat excluded. Inspect the first complete run: npm run evaluate -- show ${rows[0]?.first}`;
    else if (baseline !== latest)
      next = "Baseline changed. Evaluate a new reviewer version against the latest approval.";
    else if (comparisonResult.hold)
      next = "Hold: inspect new critical misses. Fix the reviewer and evaluate a new version.";
  }
  const canAccept = !accepted && next === null;
  if (accepted) next = "Accepted for this series. Record a new reviewer version to compare.";
  if (canAccept)
    next = `${comparisonResult.investigate ? "Investigate the drop (>3 pp) and repeat before approval. " : ""}Approval updates this series and sets the calibration reviewer for new series in this suite. After verifying cases and provenance, local admin: npm run evaluate -- accept ${id}`;
  return { id, accepted, canAccept, next, comparison: comparisonResult, ...result };
}

// Callers own the transaction: the lock spans the observation and its ledger entry.
export async function recordInTransaction(db: Client, input: Input) {
  const started = performance.now();
  const result = score(input);
  const baseline = await lockSeries(db, result);
  const advice = await calibrationAdvice(db, result, baseline, false);
  if (advice) throw new SetupError(advice);
  const id = await startRun(db, { kind: "evaluation" });
  await db.query(
    `INSERT INTO evaluation.runs(id,series,version,complete,baseline,supplied,metric) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, result.series, result.reviewer.version, result.complete, baseline, input, result.metric],
  );
  const out = await report(db, id, result, baseline, baseline);
  await recordAttempt(db, {
    id: randomUUID(),
    runId: id,
    stage: "score",
    outcome: result.complete ? "succeeded" : "failed",
    elapsedMs: Math.round(performance.now() - started),
    estimate: { usd: "0", pricingVersion: "local-offline-score-v1" },
  });
  return out;
}

export async function inspectInTransaction(db: Client, id: string, accept: boolean) {
  const { rows } = await db.query<{
    supplied: unknown;
    metric: string;
    series: string;
    version: string;
    complete: boolean;
    baseline: string;
  }>("SELECT supplied,series,version,complete,baseline,metric FROM evaluation.runs WHERE id=$1", [
    id,
  ]);
  const row = rows[0];
  if (!row)
    throw new SetupError(
      "Evaluation run not found. Check the UUID from npm run evaluate -- record FILE and retry.",
    );
  // Recompute from the immutable artifact. Never promote a caller-supplied score.
  const result = score(validate(row.supplied));
  if (result.metric !== row.metric)
    throw new SetupError(
      `Stored scoring profile: ${row.metric}. Use the matching scorer to inspect this run. No approval.`,
    );
  if (
    result.series !== row.series ||
    result.reviewer.version !== row.version ||
    result.complete !== row.complete
  )
    throw new SetupError(
      "Stored evaluation does not match this scoring protocol. Verify the original artifact and scorer version.",
    );
  const latest = await lockSeries(db, result);
  const out = await report(db, id, result, row.baseline, latest);
  if (out.canAccept) {
    const advice = await calibrationAdvice(db, result, latest, true);
    if (advice) {
      if (accept) throw new SetupError(advice);
      return { ...out, canAccept: false, next: advice };
    }
  }
  if (!accept || out.accepted) return out;
  if (!out.canAccept) throw new SetupError(`Cannot accept. ${out.next}`);
  await db.query(
    "INSERT INTO evaluation.accepted(id,series,version,score,cases,suite,reviewer) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [
      id,
      result.series,
      result.reviewer.version,
      result.score,
      JSON.stringify(result.cases),
      result.suite,
      result.reviewer,
    ],
  );
  return {
    ...out,
    accepted: true,
    canAccept: false,
    next: "Accepted for this series. Record a new reviewer version to compare.",
  };
}
