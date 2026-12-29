import { hash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Client } from "pg";
import { recordAttempt } from "../accounting.ts";
import { SetupError } from "../config.ts";
import type { planFlows } from "../index/flows.ts";
import { type LandingGit, TransferLimit } from "../index/git.ts";
import { qaScope } from "../qa/command.ts";
import { sameDependencies } from "../qa/dependencies.ts";
import { type Plan as Journey, planSchema } from "../qa/goal.ts";
import { inputs, UnsupportedInput } from "../qa/inputs.ts";
import { type Credentials, runLive } from "../qa/run.ts";
import { agentBrowser, image, playwright } from "../qa/sandbox.ts";
import { localBrowser } from "./browser.ts";
import type { LocalSelection, QAReference } from "./material.ts";
import { model, planning } from "./protocol.ts";

type Bundle = ReturnType<typeof inputs>;
type Plan = Awaited<ReturnType<typeof planFlows>>;

function describe(bundle: Bundle) {
  const files = [...bundle.dependencies, ...bundle.files];
  return {
    files: files.length,
    bytes: files.reduce((n, f) => n + f.content.length, 0),
    lock: bundle.lockDigest,
    registryInputs: bundle.dependencies.map((f) => f.path),
    digest: hash("sha256", JSON.stringify(files.map((f) => [f.path, hash("sha256", f.content)]))),
  };
}

export function prepareSandbox(
  git: LandingGit,
  selection: LocalSelection,
  plan: Plan,
  bundle = inputs,
  prompt = "",
) {
  const { repository, requestId, target, head } = selection;
  const { base } = plan;
  const source = bundle(git, head);
  let replay: Bundle | undefined;
  try {
    const candidate = bundle(git, base);
    if (plan.scenario === plan.baseScenario && sameDependencies(candidate, source))
      replay = candidate;
  } catch (error) {
    if (!(error instanceof UnsupportedInput || error instanceof TransferLimit)) throw error;
  }
  const transfer = { head: describe(source), ...(replay && { base: describe(replay) }) };
  const driver = readFileSync(new URL("../../scripts/qa-driver.mjs", import.meta.url));
  const goalDriver = readFileSync(new URL("../../scripts/qa-goal.mjs", import.meta.url));
  const tools = {
    planner: model,
    journey: hash("sha256", goalDriver),
    planning: hash("sha256", JSON.stringify([planning, prompt])),
    image,
    agentBrowser,
    playwright,
    driver: hash("sha256", driver),
  };
  const policy = `local-qa-v4/paired/F01-F03/${plan.scenario}`;
  const qaKey = hash(
    "sha256",
    JSON.stringify([policy, repository, target, base, head, tools, transfer, selection.diffGoal]),
  );
  const pins = {
    repository,
    target,
    base,
    head,
    qaKey,
    lock: source.lockDigest,
    paired: true,
    equivalent: Boolean(replay),
    scenario: plan.scenario,
  };
  const scope = {
    ...qaScope(plan),
    ...(selection.diffGoal && { diffGoal: selection.diffGoal }),
    origin: "local",
    repository,
    requestId,
    qaKey,
    tools,
    policy,
    transfer,
  };
  return { pins, scope, source, replay, driver, goalDriver, prompt };
}
type Prepared = ReturnType<typeof prepareSandbox>;

export function validateQA(
  prepared: Prepared,
  value: unknown,
  record?: { id: string; reused: boolean },
) {
  const { summary, attempts, cancelled } = localBrowser(value, prepared.pins);
  // A copied key cannot override contradictory policy or transfer metadata.
  for (const field of [
    "tools",
    "policy",
    "transfer",
    "scenario",
    "baseScenario",
    "diffGoal",
  ] as const) {
    if (!isDeepStrictEqual((value as Record<string, unknown>)[field], prepared.scope[field]))
      throw new SetupError(`Invalid --qa FILE ${field}. Supply the matching local report.json.`);
  }
  const { cleanup } = summary.infrastructure;
  const stopped = !cleanup || cancelled;
  const next = stopped
    ? "QA interrupted or cleanup unconfirmed. No inference. Check resources and charges before --live --allow-sandbox --rerun."
    : "Keep the private report. To retry inference only after checking charges, use --live --qa FILE --rerun.";
  // Never use a path, guidance or free-form text from a supplied report.
  const file = record ? join((value as { dir: string }).dir, "report.json") : undefined;
  const reference: QAReference = {
    ...(record && { id: record.id }),
    ...(file && { file }),
    ...(file &&
      (value as { gallery?: string }).gallery === "index.html" && {
        gallery: join(dirname(file), "index.html"),
      }),
    attempts,
    cleanup,
    next,
    notRun: prepared.scope.notRun,
    replay: summary.base?.status ?? (summary.infrastructure.base ? "inconclusive" : "not run"),
    status: cancelled ? "cancelled" : summary.status,
  };
  return {
    reference,
    summary,
    stopped,
    qa: {
      ...reference,
      regression: summary.regression,
      ...(record && { reused: record.reused }),
      transfer: prepared.scope.transfer,
    },
  };
}

async function planJourney(
  db: Client,
  runId: string,
  key: string,
  prompt: string,
  signal: AbortSignal,
) {
  const attempt = randomUUID();
  const { gateway } = await import("./gateway.ts");
  const start = performance.now();
  console.error("QA: planning extra browser steps from the diff…");
  const answer = await gateway({ model, key, signal, system: planning, prompt });
  let plan: Journey | null = null;
  if (answer.text && !answer.failure && !signal.aborted) {
    try {
      plan = planSchema.parse(JSON.parse(answer.text));
    } catch {
      /* No arbitrary model code. */
    }
  }
  await recordAttempt(db, {
    id: attempt,
    runId,
    stage: "qa_plan",
    outcome: signal.aborted ? "cancelled" : plan ? "succeeded" : "failed",
    elapsedMs: Math.round(performance.now() - start),
    usage: answer.usage,
    ...(answer.estimate && { estimate: answer.estimate }),
  });
  if (signal.aborted) throw new SetupError("QA planning cancelled. No sandbox provisioned.");
  return { attempt, plan };
}

// Session lock for racing CLIs, committed marker for process death. No network
// operation is inside a transaction or retried on a lost provider response.
export async function sandbox(
  db: Client,
  prepared: Prepared,
  credentials: Credentials,
  keyGateway: string,
  cancel: AbortSignal,
  rerun: boolean,
) {
  const { scope, source, replay } = prepared;
  const key = [scope.qaKey];
  const lock = "hashtextextended($1,7137255)";
  const claimed = await db.query(`SELECT pg_try_advisory_lock(${lock}) AS acquired`, key);
  if (!claimed.rows[0].acquired)
    throw new SetupError("Sandbox QA is busy. Wait and retry without --rerun.");
  try {
    if (!rerun) {
      const {
        rows: [prior],
      } = await db.query<{ id: string; result: unknown }>(
        "SELECT id,result FROM review.qa_jobs LEFT JOIN review.qa_reports USING(id) WHERE fingerprint=$1 ORDER BY ordinal DESC LIMIT 1",
        key,
      );
      if (prior) {
        if (!prior.result)
          throw new SetupError(
            `Sandbox QA ${prior.id} pending or interrupted. Inspect sentinela review show ${prior.id}, Vercel cleanup and charges before --live --allow-sandbox --rerun.`,
          );
        return validateQA(prepared, prior.result, { id: prior.id, reused: true });
      }
    }
    const id = randomUUID();
    await db.query(
      `WITH reservation AS (
       INSERT INTO telemetry.runs(id,kind,head_sha) VALUES ($1,'local_review',$2) RETURNING id
     ) INSERT INTO review.qa_jobs(id,fingerprint,scope) SELECT id,$3,$4 FROM reservation`,
      [id, scope.head, scope.qaKey, scope],
    );
    console.error(`Private Sandbox QA: ${id}`);
    try {
      const journey = await planJourney(db, id, keyGateway, prepared.prompt, cancel);
      const result = await runLive(
        { db, credentials, cancel },
        {
          runId: id,
          driver: prepared.driver,
          ...(journey.plan?.steps.length && {
            target: { plan: journey.plan, driver: prepared.goalDriver },
          }),
        },
        scope.head,
        scope.base,
        source,
        () => {
          if (!replay) throw new SetupError("Equivalent base unavailable.");
          return replay;
        },
        { ...scope, planning: journey },
      );
      await db.query("INSERT INTO review.qa_reports(id,result) VALUES ($1,$2)", [id, result]);
      return validateQA(prepared, result, { id, reused: false });
    } catch (error) {
      const detail = error instanceof SetupError ? error.message : "Incomplete QA.";
      throw new SetupError(
        `${detail} Inspect sentinela review show ${id} and reconcile Vercel resources and charges before retrying.`,
      );
    }
  } finally {
    await db
      .query(`SELECT pg_advisory_unlock(${lock})`, key)
      .catch(() => console.error("QA lock release failed. Check the ledger before retrying."));
  }
}
