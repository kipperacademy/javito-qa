import type { Client } from "pg";

type Scope =
  | { kind: "review"; pr: number; headSha: string }
  | { kind: "local_review"; headSha: string }
  | { kind: "indexing" | "snapshot" | "evaluation" };

export async function startRun(client: Client, scope: Scope): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    "INSERT INTO telemetry.runs(kind,pr,head_sha) VALUES ($1,$2,$3) RETURNING id",
    [
      scope.kind,
      scope.kind === "review" ? scope.pr : null,
      scope.kind === "review" || scope.kind === "local_review" ? scope.headSha : null,
    ],
  );
  if (!rows[0]) throw new Error("Run was not created.");
  return rows[0].id;
}

export interface Attempt {
  id: string;
  runId: string;
  stage: string;
  outcome: "succeeded" | "failed" | "cancelled" | "superseded";
  elapsedMs: number;
  usage?: {
    model: string;
    uncachedInput?: number;
    cachedInput?: number;
    output?: number;
    embeddings?: number;
  };
  sandbox?: {
    cpuMs?: number;
    memoryMbMs?: number;
    runtimeMs?: number;
    other?: Record<string, { quantity: number; unit: string }>;
  };
  estimate?: { usd: string; pricingVersion: string };
}

export async function recordAttempt(client: Client, attempt: Attempt) {
  const { usage, sandbox, estimate } = attempt;
  await client.query(
    `INSERT INTO telemetry.attempts(
    id,run_id,stage,outcome,elapsed_ms,model,uncached_input_tokens,cached_input_tokens,
    output_tokens,embedding_tokens,cpu_ms,memory_mb_ms,sandbox_ms,estimated_usd,pricing_version,other_usage
  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      attempt.id,
      attempt.runId,
      attempt.stage,
      attempt.outcome,
      attempt.elapsedMs,
      usage?.model,
      usage?.uncachedInput,
      usage?.cachedInput,
      usage?.output,
      usage?.embeddings,
      sandbox?.cpuMs,
      sandbox?.memoryMbMs,
      sandbox?.runtimeMs,
      estimate?.usd,
      estimate?.pricingVersion,
      sandbox?.other,
    ],
  );
}

export async function reconcile(client: Client, attemptId: string, usd: string) {
  await client.query("INSERT INTO telemetry.receipts(attempt_id,reconciled_usd) VALUES ($1,$2)", [
    attemptId,
    usd,
  ]);
}
