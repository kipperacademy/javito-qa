import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { Client } from "pg";
import { z } from "zod";
import { recordAttempt, startRun } from "../accounting.ts";
import { SetupError } from "../config.ts";

export const EMBEDDING_MODEL = "text-embedding-3-small";
export const MODEL = `openai/${EMBEDDING_MODEL}`;

export function embeddingKey(): string {
  try {
    const key = parseEnv(readFileSync(".env", "utf8")).AI_GATEWAY_API_KEY?.trim();
    if (key) return key;
  } catch {
    throw new SetupError(
      "Cannot read .env for AI_GATEWAY_API_KEY. Check the local file and its permissions.",
    );
  }
  throw new SetupError(
    "Set AI_GATEWAY_API_KEY in the local .env to use Vercel AI Gateway, or omit --embed to stay local.",
  );
}

const tokenCount = z.int().nonnegative().optional().catch(undefined);
const billing = z.object({
  usage: z.object({ prompt_tokens: tokenCount, total_tokens: tokenCount }),
});
const batch = z.object({
  model: z.literal(MODEL),
  data: z.array(z.object({ index: z.int(), embedding: z.array(z.number()).length(1536) })),
});

export async function embed(db: Client, input: string[], key: string): Promise<number[][]> {
  const runId = await startRun(db, { kind: "indexing" });
  const started = performance.now();
  let embeddings: number | undefined;
  let succeeded = false;
  let guidance = "Check connectivity and retry. Search without --embed to stay local.";
  try {
    const response = await fetch("https://ai-gateway.vercel.sh/v1/embeddings", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, input, encoding_format: "float" }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 401 || response.status === 403)
      guidance =
        "Check AI_GATEWAY_API_KEY in the local .env and Vercel AI Gateway access, then retry.";
    else if (response.status === 402)
      guidance = "Check Vercel AI Gateway credits and spending limits, then retry.";
    else if (response.status === 429)
      guidance = "Rate limit or quota reached. Check quota and retry later.";
    else if (response.status >= 500) guidance = "Provider unavailable. Retry later.";
    else if (!response.ok)
      guidance = "Provider rejected the request. Check input and model access before retrying.";
    else
      guidance =
        "Invalid embedding response. Check the provider and model before retrying; the request may have been billed. Search without --embed to stay local.";
    const body: unknown = await response.json();
    const usage = billing.safeParse(body).data?.usage;
    embeddings = usage?.prompt_tokens ?? usage?.total_tokens;
    if (!response.ok) throw new Error();

    const { data } = batch.parse(body);
    if (data.length !== input.length) throw new Error();
    data.sort((a, b) => a.index - b.index);
    const vectors = data.map(({ index, embedding }, i) => {
      const vector = embedding.map(Math.fround);
      if (index !== i || !vector.every(Number.isFinite) || !vector.some((v) => v !== 0)) {
        throw new Error();
      }
      return vector;
    });
    succeeded = true;
    return vectors;
  } catch {
    throw new SetupError(`Embedding request failed. ${guidance}`);
  } finally {
    await recordAttempt(db, {
      id: randomUUID(),
      runId,
      stage: "embeddings",
      outcome: succeeded ? "succeeded" : "failed",
      elapsedMs: Math.round(performance.now() - started),
      usage: embeddings === undefined ? { model: MODEL } : { model: MODEL, embeddings },
    });
  }
}
