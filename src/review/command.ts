import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { type Mode, material, type Selection } from "./material.ts";
import { run, show } from "./run.ts";

const usage =
  "Usage: npm run review -- PR_NUMBER TARGET_SHA HEAD_SHA [--context | --compare] [--qa FILE] [--live [--rerun]]; or npm run review -- show RUN_UUID.";
export const reviewHelp = `${usage}

Default: local preflight only. Use 40-character lowercase Git SHAs.
--context adds indexed evidence. --qa FILE includes context and a matching private QA report.
--compare compares diff and context, plus browser evidence if supplied.
--live sends source to AI Gateway and may incur charges. --rerun repeats every selected arm.
show reads one private report. See docs/review.md for coverage and retry guidance.`;
const oid = /^[a-f0-9]{40}$/;

function credential() {
  try {
    const value = parseEnv(readFileSync(".env", "utf8")).AI_GATEWAY_API_KEY;
    if (value && /^[!-~]{1,512}$/.test(value)) return value;
  } catch {}
  throw new SetupError(
    "Set AI_GATEWAY_API_KEY in the local .env (1–512 printable ASCII characters, no spaces) or omit --live and --rerun for local preflight.",
  );
}

export function parseReview(args: string[]) {
  const [number, target, head, ...flags] = args;
  if (!number || !/^[1-9]\d{0,9}$/.test(number) || Number(number) > 2147483647)
    throw new SetupError(`Expected PR_NUMBER: integer 1–2147483647. ${usage}`);
  if (!target || !oid.test(target))
    throw new SetupError(`Expected TARGET_SHA: 40 lowercase hexadecimal characters. ${usage}`);
  if (!head || !oid.test(head))
    throw new SetupError(`Expected HEAD_SHA: 40 lowercase hexadecimal characters. ${usage}`);
  const options = new Set<string>();
  let file: string | undefined;
  while (flags.length) {
    const flag = flags.shift();
    if (
      !flag ||
      !["--live", "--compare", "--context", "--qa", "--rerun"].includes(flag) ||
      options.has(flag)
    )
      throw new SetupError(`Unknown or repeated option. ${usage}`);
    options.add(flag);
    if (flag === "--qa") {
      file = flags.shift();
      if (!file?.trim() || file.startsWith("-"))
        throw new SetupError(`Expected --qa FILE: path to private qa --live JSON. ${usage}`);
    }
  }
  const live = options.has("--live");
  const rerun = options.has("--rerun");
  if (rerun && !live)
    throw new SetupError(`--rerun requires --live and can incur new charges. ${usage}`);
  const compare = options.has("--compare");
  if (options.has("--context") && (compare || file))
    throw new SetupError(
      `--compare and --qa already include retrieval. Remove --context. ${usage}`,
    );
  const modes: Mode[] = compare
    ? ["diff", "context"]
    : options.has("--context")
      ? ["context"]
      : file
        ? []
        : ["diff"];
  if (file) modes.push("browser");
  const selection: Selection = { pr: Number(number), target, head, modes, ...(file && { file }) };
  return { selection, live, rerun };
}

type Report = Awaited<ReturnType<typeof show>> & { reused?: boolean };
const recovery = {
  access: "Verify the local Gateway key and model access.",
  timeout: "The Gateway deadline expired. Check service status.",
  "rate-limit": "Wait for the Gateway rate limit to clear.",
  transport: "Check connectivity and Gateway availability.",
  response: "No valid completed review. Check the model, input size and protocol.",
};

function partial({ scope: { coverage: c } }: Report) {
  return Boolean(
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

function summarize(reports: Report[], cancelled = false) {
  const failed = reports.some((r) => r.status !== "reviewed");
  const limited = reports.some(partial);
  const status = cancelled ? "cancelled" : failed ? "incomplete" : limited ? "partial" : "reviewed";
  if (cancelled) process.exitCode = 130;
  else if (failed || limited) process.exitCode = 2;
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

export function prepareReview(args: string[]) {
  if (args[0] === "show") {
    const id = args[1];
    if (!id || !/^([a-f0-9]{8}-)([a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
      throw new SetupError(`Expected RUN_UUID: lowercase UUID from review output. ${usage}`);
    if (args.length > 2)
      throw new SetupError(
        `Unexpected argument after RUN_UUID. Remove extra arguments; show is read-only. ${usage}`,
      );
    return async (db: Client) => summarize([await show(db, id)]);
  }
  const { selection, live, rerun } = parseReview(args);
  const key = live ? credential() : undefined;
  return async (db: Client) => {
    console.error("Preparing local shadow review…");
    const jobs = await material(db, selection);
    if (!key)
      return {
        status: "preflight only, not reviewed",
        next: jobs[0]?.input.lines.length
          ? "Inspect the pinned scope. Only after approval for source transfer and charges, set AI_GATEWAY_API_KEY in .env and repeat with --live."
          : "No eligible changed lines. Inspect the diff locally.",
        scopes: jobs.map(({ scope, fingerprint }) => ({ ...scope, fingerprint })),
      };
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      process.exitCode = 130;
      console.error("Cancelling review; checking the ledger…");
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const reports = [];
    try {
      for (const job of jobs) {
        if (controller.signal.aborted) break;
        reports.push(await run(db, job, { key, signal: controller.signal, rerun }));
      }
      return summarize(reports, controller.signal.aborted);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  };
}
