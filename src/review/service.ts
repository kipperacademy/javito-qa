import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { LandingGit } from "../index/git.ts";
import type { inputs } from "../qa/inputs.ts";
import type { Credentials } from "../qa/run.ts";
import { type LocalSelection, type Material, material, type Selection } from "./material.ts";
import { diffGoal } from "./protocol.ts";
import { run, show } from "./run.ts";

export const repository = "kipperacademy/kipperacademy-landing";
type Execution =
  { live: false } | { live: true; key: string; rerun: boolean; sandbox?: Credentials };
export type ReviewRequest = {
  repository: typeof repository;
  requestId: string;
  signal: AbortSignal;
  policy: Execution;
} & (
  | ({ origin: "pr" } & Selection)
  | ({ origin: "local"; evidence?: { value: unknown } } & LocalSelection)
);

type Report = Awaited<ReturnType<typeof show>> & { reused?: boolean };
const recovery = {
  access: "Verify the local Gateway key and model access.",
  timeout: "The Gateway deadline expired. Check service status.",
  "rate-limit": "Wait for the Gateway rate limit to clear.",
  transport: "Check connectivity and Gateway availability.",
  "gateway-http": "Gateway rejected the request. Check model availability, input size and options.",
  "gateway-error": "Gateway reported an error. Check Gateway and upstream model status.",
  "gateway-envelope": "Invalid Gateway response. Check compatibility with the pinned Gateway SDK.",
  "gateway-size": "Gateway response exceeded 1 MiB. Review a smaller change.",
  "gateway-content": "Unexpected Gateway content. Check model support for tool-free JSON output.",
  sdk: "The AI SDK could not complete the request. Check the pinned SDK versions and model support.",
  "finish-length": "Output token limit reached. Review a smaller change.",
  "finish-filter": "Model output was filtered. Inspect the change manually.",
  "finish-tools": "The model requested tools. Check model support for tool-free JSON output.",
  "finish-error": "Model generation failed. Check upstream model status.",
  "finish-other": "No completed model response. Check provider status and model compatibility.",
  empty: "The model returned no answer. Check model availability and output limits.",
  json: "Invalid model JSON. Check model support for structured output.",
  schema: "Model JSON did not match the review schema. Check structured output compatibility.",
  anchor: "Invalid changed-line anchor. Inspect the pinned diff manually.",
  position: "Invalid verifier selection. Inspect the pinned diff manually.",
  sensitive: "Unsafe model text was discarded. Inspect the change locally before sharing it again.",
  response: "No valid completed review. Check the model, input size and protocol.",
} satisfies Record<NonNullable<Report["failure"]>, string>;

function partial(report: Report) {
  const c = report.scope.coverage;
  return Boolean(
    report.scope.qa?.notRun.length ||
      (report.scope.diffGoal &&
        (!report.assessment || report.assessment.verdict === "inconclusive")) ||
      (typeof c.browser === "object" &&
        (c.browser.regression?.incomplete ||
          c.browser.targeted?.head?.some((r) => r.status !== "pass"))) ||
      c.excludedFiles ||
      c.omittedFiles ||
      c.unqueriedPaths ||
      c.unmapped ||
      c.broadenedBy?.some((reason) => reason !== "global") ||
      c.flows?.some((flow) => flow.gaps) ||
      (c.queries && !c.citations?.length) ||
      (typeof c.browser === "object" && c.browser.status === "inconclusive"),
  );
}

export function summarize(reports: Report[], cancelled = false) {
  const failed = reports.some((r) => r.status !== "reviewed");
  const limited = reports.some(partial);
  const status = cancelled ? "cancelled" : failed ? "incomplete" : limited ? "partial" : "reviewed";
  const next = cancelled
    ? "Check recorded attempts before retrying. An explicit --rerun can incur charges."
    : reports.some((r) => r.status === "unreviewable")
      ? "No eligible changed lines. Inspect the diff locally; no model called."
      : failed
        ? "Check the ledger and each arm’s recovery guidance. Wait for active jobs. Retry only the failed arm with --live --rerun; charges may apply."
        : "Inspect findings and coverage manually. Not release approval. No GitHub action taken.";
  return {
    status,
    next,
    comparison: reports.map((report) => ({
      id: report.id,
      mode: report.mode,
      status: report.status,
      partialCoverage: partial(report),
      failure: report.failure,
      recovery: report.failure && recovery[report.failure],
      elapsedMs: report.elapsedMs,
      reused: report.reused,
      recordedCalls: report.attempts.length,
      findings: report.findings.length,
    })),
    reports,
  };
}

export type ReviewReport = ReturnType<typeof summarize>;

function preview(jobs: Material[], pending = false) {
  return {
    status: "preflight only, not reviewed",
    next: jobs[0]?.input.lines.length
      ? "Inspect the pinned scope. Only after approval for source transfer and charges, set AI_GATEWAY_API_KEY in .env and repeat with --live."
      : "No eligible changed lines. Inspect the diff locally.",
    scopes: jobs.map(({ scope, fingerprint }) => ({ ...scope, ...(!pending && { fingerprint }) })),
  };
}

export class ReviewService {
  private readonly db: Client;
  private readonly git: LandingGit;
  private readonly bundle: typeof inputs | undefined;
  constructor(db: Client, git = new LandingGit(), bundle?: typeof inputs) {
    this.db = db;
    this.git = git;
    this.bundle = bundle;
  }

  async execute(request: ReviewRequest) {
    const { policy, signal, modes } = request;
    const provision = policy.live && policy.sandbox;
    if (
      request.repository !== repository ||
      (provision && request.origin !== "local") ||
      (request.origin === "local" && "pr" in request)
    )
      throw new SetupError("Unsupported repository or Sandbox policy.");
    if (request.origin === "pr") {
      if (
        !Number.isInteger(request.pr) ||
        request.pr < 1 ||
        request.pr > 2147483647 ||
        (modes.includes("browser") && !request.file)
      )
        throw new SetupError("Expected a valid PR number and PR evidence for browser review.");
      const jobs = await material(this.db, request, this.git);
      return this.analyze(jobs, policy, signal);
    }
    if (request.diffGoal !== undefined && !diffGoal.safeParse(request.diffGoal).success)
      throw new SetupError("Invalid --diff-goal. Use one line without credentials.");
    const browser = modes[0] === "browser";
    if (
      modes.length !== 1 ||
      !["browser", "diff", "context"].includes(modes[0] ?? "") ||
      (!browser && (request.evidence || provision)) ||
      (browser && policy.live && Boolean(request.evidence) === Boolean(provision))
    )
      throw new SetupError(
        "Choose exactly one local mode. Live browser review requires either --allow-sandbox or --qa FILE.",
      );
    const { prepareMaterial } = await import("./material.ts");
    const prepared = await prepareMaterial(this.db, request, this.git);
    if (!browser || !prepared.hasLines) return this.analyze(prepared.jobs(), policy, signal);
    if (!prepared.plan)
      throw new SetupError("Missing indexed browser plan. Check local migrations.");
    const { prepareSandbox, sandbox, validateQA } = await import("./qa.ts");
    const qa = prepareSandbox(
      this.git,
      request,
      prepared.plan,
      this.bundle,
      JSON.stringify(prepared.jobs()[0]?.input),
    );
    const { scope } = qa;
    const check = request.evidence
      ? validateQA(qa, request.evidence.value)
      : provision && policy.live && !signal.aborted
        ? await sandbox(this.db, qa, provision, policy.key, signal, policy.rerun)
        : undefined;
    if (!check)
      return {
        ...preview(prepared.jobs(), true),
        ...(signal.aborted && { status: "cancelled" }),
        qa: { ...scope, status: "not run" },
        next: signal.aborted
          ? "Cancelled before QA. No inference."
          : "Inspect transfer and missing coverage. --live permits Gateway charges; add --allow-sandbox for paid QA planning, head and equivalent base QA, or --qa FILE for matching private evidence.",
      };
    const jobs = prepared.jobs(check.summary, check.reference, scope.qaKey);
    const evidence = {
      ...check.qa,
      ledger: await qaLedger(this.db, check.qa.attempts, request.head),
    };
    if (check.stopped || signal.aborted)
      return {
        ...preview(jobs, true),
        status: signal.aborted ? "cancelled" : "incomplete",
        next: check.reference.next,
        qa: evidence,
      };
    return { ...(await this.analyze(jobs, policy, signal)), qa: evidence };
  }

  private async analyze(jobs: Material[], policy: Execution, signal: AbortSignal) {
    if (!policy.live) return preview(jobs);
    const reports = [];
    for (const job of jobs) {
      if (signal.aborted) break;
      reports.push(await run(this.db, job, { key: policy.key, signal, rerun: policy.rerun }));
    }
    return summarize(reports, signal.aborted);
  }
}

export async function qaLedger(db: Client, attempts: string[], head: string) {
  if (!attempts.length) return [];
  const { rows } = await db.query(
    `SELECT a.id,a.stage,a.outcome,a.elapsed_ms,a.model,
    a.uncached_input_tokens AS "uncachedInput",a.cached_input_tokens AS "cachedInput",a.output_tokens AS output,
    a.cpu_ms AS "cpuMs",a.memory_mb_ms AS "memoryMbMs",a.sandbox_ms AS "sandboxMs",
    a.pricing_version AS "pricingVersion",coalesce(b.reconciled_usd,a.estimated_usd) AS usd,
    CASE WHEN b.reconciled_usd IS NOT NULL THEN 'receipt' WHEN a.estimated_usd IS NOT NULL THEN 'estimate' ELSE 'unknown' END AS pricing
    FROM telemetry.attempts a JOIN review.qa_jobs j ON j.id=a.run_id LEFT JOIN telemetry.receipts b ON b.attempt_id=a.id
    WHERE a.id=ANY($1::uuid[]) AND j.scope->>'head'=$2 ORDER BY a.recorded_at,a.id`,
    [attempts, head],
  );
  return rows;
}

export async function saved(db: Client, id: string) {
  const report = await show(db, id);
  return {
    ...summarize([report]),
    ...(report.scope.qa && {
      qa: {
        ...report.scope.qa,
        ledger: await qaLedger(db, report.scope.qa.attempts, report.scope.head),
        ...(typeof report.scope.coverage.browser === "object" && {
          regression: report.scope.coverage.browser.regression,
        }),
      },
    }),
  };
}
