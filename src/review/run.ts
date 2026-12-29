import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { type Attempt, recordAttempt } from "../accounting.ts";
import { SetupError } from "../config.ts";
import type { Answer, gateway } from "./gateway.ts";
import type { Material } from "./material.ts";
import {
  assessed,
  candidates,
  confirmed,
  discovery,
  goalDiscovery,
  model,
  type Proposal,
  ProtocolError,
  verification,
} from "./protocol.ts";

interface Options {
  key: string;
  rerun: boolean;
  signal: AbortSignal;
  send?: typeof gateway;
}

type Result = {
  status: "reviewed" | "failed" | "cancelled" | "pending-or-interrupted" | "unreviewable";
  findings: (Omit<Proposal, "anchor"> & { path: string; line: number; side: string })[];
  assessment?: {
    verdict: ReturnType<typeof assessed>["assessment"]["verdict"];
    reason: string;
    evidence: { path: string; side: string; line: number }[];
  };
  elapsedMs?: number;
  failure?: Answer["failure"] | "response"; // v1 reports used "response".
};

export async function show(db: Client, id: string) {
  const {
    rows: [report],
  } = await db.query<{
    scope: Material["scope"];
    result: Result | null;
    fingerprint: string;
  }>(
    "SELECT scope,result,fingerprint FROM review.jobs LEFT JOIN review.reports USING(id) WHERE id=$1",
    [id],
  );
  if (!report)
    throw new SetupError(
      "Review not found. Check RUN_UUID in the private review output and the local database.",
    );
  const { rows: attempts } = await db.query(
    `SELECT id,stage,outcome,elapsed_ms::int AS "elapsedMs",model,
    uncached_input_tokens AS "uncachedInput",cached_input_tokens AS "cachedInput",output_tokens AS output,
    pricing_version AS "pricingVersion", coalesce(reconciled_usd,estimated_usd) AS usd, CASE WHEN reconciled_usd IS NOT NULL THEN 'receipt'
      WHEN estimated_usd IS NOT NULL THEN 'estimate' ELSE 'unknown' END AS pricing
    FROM telemetry.attempts a LEFT JOIN telemetry.receipts b ON b.attempt_id=a.id WHERE run_id=$1 ORDER BY recorded_at,id`,
    [id],
  );
  const result: Result = report.result ?? { status: "pending-or-interrupted", findings: [] };
  return {
    id,
    status: result.status,
    mode: report.scope.mode,
    findings: result.findings,
    ...(result.assessment && { assessment: result.assessment }),
    elapsedMs: result.elapsedMs,
    failure: result.failure,
    attempts,
    scope: report.scope,
    fingerprint: report.fingerprint,
  };
}

async function analyze(db: Client, id: string, job: Material, options: Options): Promise<Result> {
  const { key, signal } = options;
  const { lines } = job.input;
  const local = job.scope.pr === undefined;
  const started = performance.now();
  let assessment: Result["assessment"];
  let failure: Answer["failure"];
  function result(status: Result["status"], approved: Proposal[] = []): Result {
    return {
      status,
      elapsedMs: Math.round(performance.now() - started),
      ...(assessment && { assessment }),
      ...(status === "failed" && { failure: failure ?? "sdk" }),
      findings: approved.map(({ anchor, ...fields }) => {
        const hit = lines[anchor - 1];
        if (!hit) throw new Error("Unreachable anchor");
        return { path: hit.path, line: hit.line, side: hit.side, ...fields };
      }),
    };
  }
  if (!lines.length) return result("unreviewable");
  async function request(proposals?: Proposal[]) {
    if (signal.aborted) return;
    const stage = proposals ? "verify" : "discover";
    console.error(`Shadow review ${id}: ${job.scope.mode} / ${stage}…`);
    const start = performance.now();
    let answer: Answer = { usage: { model } };
    let accepted: Proposal[] | undefined;
    try {
      const send = options.send ?? (await import("./gateway.ts")).gateway;
      answer = await send({
        model,
        signal,
        key,
        local,
        system: proposals ? verification : job.input.diffGoal ? goalDiscovery : discovery,
        prompt: JSON.stringify({ ...job.input, candidates: proposals }),
      });
      failure = answer.failure;
      if (!failure && !signal.aborted) {
        const text = answer.text ?? "";
        if (!proposals && job.input.diffGoal) {
          const batch = assessed(text, lines.length);
          const { anchors, verdict, reason } = batch.assessment;
          const targeted = job.input.browser?.targeted;
          const conflict =
            verdict === "met" &&
            targeted &&
            (!targeted.head || targeted.head.some((row) => row.status !== "pass"));
          assessment = {
            verdict: conflict ? "inconclusive" : verdict,
            reason: conflict
              ? "O modelo indicou sucesso, mas o QA extra não confirmou o objetivo nos dois dispositivos."
              : reason,
            evidence: anchors.map((anchor) => {
              const hit = lines[anchor - 1];
              if (!hit) throw new ProtocolError("anchor");
              return { path: hit.path, side: hit.side, line: hit.line };
            }),
          };
          accepted = batch.findings;
        } else
          accepted = proposals ? confirmed(text, proposals) : candidates(text, lines.length, local);
      }
    } catch (error) {
      // Never include provider errors, untrusted output or schema diagnostics.
      failure = error instanceof ProtocolError ? error.code : "sdk";
    }
    const attempt: Attempt = {
      id: randomUUID(),
      runId: id,
      stage: `shadow_${job.scope.mode}_${stage}`,
      outcome: signal.aborted ? "cancelled" : accepted ? "succeeded" : "failed",
      elapsedMs: Math.round(performance.now() - start),
      usage: answer.usage,
      ...(answer.estimate && { estimate: answer.estimate }),
    };
    await recordAttempt(db, attempt);
    return accepted;
  }
  const draft = await request();
  const verified = draft?.length ? await request(draft) : draft;
  if (signal.aborted) return result("cancelled");
  return verified ? result("reviewed", verified) : result("failed");
}

// Keep requests outside transactions. A session lock covers even explicit
// reruns. The committed job is also the recovery marker after a crash.
export async function run(db: Client, job: Material, options: Options) {
  const { scope, fingerprint } = job;
  const lock = "hashtextextended($1,7137254)";
  const { rows } = await db.query(`SELECT pg_try_advisory_lock(${lock}) AS acquired`, [
    fingerprint,
  ]);
  if (!rows[0].acquired)
    throw new SetupError(
      "This review is busy. Wait for it to finish and repeat without --rerun to reuse its result.",
    );
  let failed = false;
  try {
    if (!options.rerun) {
      const {
        rows: [prior],
      } = await db.query<{ id: string }>(
        "SELECT id FROM review.jobs WHERE fingerprint=$1 ORDER BY ordinal DESC LIMIT 1",
        [fingerprint],
      );
      if (prior) return { ...(await show(db, prior.id)), reused: true };
    }
    const id = randomUUID();
    const kind = scope.pr === undefined ? "local_review" : "review";
    await db.query(
      `WITH reservation AS (
      INSERT INTO telemetry.runs(id,kind,pr,head_sha) VALUES ($1,$6,$2,$3) RETURNING id
    ) INSERT INTO review.jobs(id,fingerprint,scope) SELECT id,$4,$5 FROM reservation`,
      [id, scope.pr ?? null, scope.head, fingerprint, scope, kind],
    );
    try {
      const result = await analyze(db, id, job, options);
      await db.query("INSERT INTO review.reports(id,result) VALUES ($1,$2)", [id, result]);
      return { ...(await show(db, id)), reused: false };
    } catch {
      const command = kind === "local_review" ? "sentinela review" : "npm run review --";
      throw new SetupError(
        `Review ${id} could not be saved or read. Charges may apply. Check the ledger and ${command} show ${id} before an explicit --rerun.`,
      );
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // The CLI closes this dedicated session after the command. Never let a
    // second connection error replace the original payment recovery message.
    try {
      await db.query(`SELECT pg_advisory_unlock(${lock})`, [fingerprint]);
    } catch {
      if (!failed)
        console.error(
          "Could not release the review lock. Check the ledger before retrying without --rerun. Charges may apply.",
        );
    }
  }
}
