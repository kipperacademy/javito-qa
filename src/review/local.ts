import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Client } from "pg";
import { loadConfig, SetupError } from "../config.ts";
import { connect } from "../db.ts";
import { LandingGit } from "../index/git.ts";
import { readEvidence } from "./browser.ts";
import { credential, withSignals } from "./command.ts";
import { diffGoal } from "./protocol.ts";
import { type Format, render } from "./render.ts";
import { qaLedger, ReviewService, repository, saved } from "./service.ts";

const help = `Usage: sentinela review [--base REF] [--head REF] [--mode diff|context|browser]
         [--diff-goal "EXPECTED OUTCOME"] [--live [--rerun]] [--allow-sandbox | --qa FILE] [--format terminal|actions|markdown|json]
       sentinela review show RUN_UUID [--format terminal|actions|markdown|json]

Default: local diff preflight; origin/main and HEAD in ~/kipperacademy-landing.
Use local branch names or full lowercase commit SHAs. No fetch or working-tree edits.
Context and browser auto-index missing commits locally, even in preflight. No embeddings.
--live permits AI Gateway transfer and charges. --rerun repeats paid work.
Live browser mode needs --qa FILE (matching local report.json) or --allow-sandbox
(paid head + equivalent merge base, plus a Gateway-planned, recorded journey when applicable).
--diff-goal states the intended result (1–2000 characters, one line, no credentials).
It is saved locally and shared with the model on --live. Inspect preflight first. No publication.`;

export function parseLocal(argv: string[], cwd = process.cwd()) {
  const [command, ...args] = argv;
  if (command !== "review") throw new SetupError(help);
  const show = args[0] === "show";
  if (show) args.shift();
  const id = show ? args.shift() : undefined;
  if (show && (!id || !/^([a-f0-9]{8}-)([a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)))
    throw new SetupError("Expected RUN_UUID: lowercase UUID from a private review or QA run.");
  const flags = new Map<string, string>();
  while (args.length) {
    const flag = args.shift();
    if (!flag || flags.has(flag) || (show && flag !== "--format"))
      throw new SetupError(`Repeated or unexpected option. ${help}`);
    if (["--rerun", "--live", "--allow-sandbox"].includes(flag)) flags.set(flag, "yes");
    else if (["--base", "--head", "--mode", "--format", "--qa", "--diff-goal"].includes(flag)) {
      const value = args.shift();
      if (!value?.trim() || value.startsWith("-"))
        throw new SetupError(`Missing value for ${flag}. ${help}`);
      flags.set(flag, value);
    } else throw new SetupError(`Unknown option. ${help}`);
  }
  const format = flags.get("--format") ?? "terminal";
  if (format !== "terminal" && format !== "actions" && format !== "markdown" && format !== "json")
    throw new SetupError("Expected --format terminal, actions, markdown or json.");
  if (id) return { format, id } as const;
  const mode = flags.get("--mode") ?? "diff";
  if (mode !== "diff" && mode !== "context" && mode !== "browser")
    throw new SetupError("Expected --mode diff, context or browser.");
  const goal = flags.get("--diff-goal")?.trim();
  if (goal && !diffGoal.safeParse(goal).success)
    throw new SetupError("Invalid --diff-goal. Use one line, 1–2000 characters, no credentials.");
  const live = flags.has("--live"),
    rerun = flags.has("--rerun"),
    allow = flags.has("--allow-sandbox"),
    file = flags.get("--qa");
  if (!live && (rerun || allow))
    throw new SetupError(
      "--rerun and --allow-sandbox require --live. Paid operations need approval.",
    );
  if ((allow || file) && mode !== "browser")
    throw new SetupError("--qa FILE and --allow-sandbox require --mode browser.");
  if (live && mode === "browser" && allow === Boolean(file))
    throw new SetupError(
      "Live browser review requires exactly one of --allow-sandbox or --qa FILE.",
    );
  return {
    format,
    mode,
    ...(goal && { diffGoal: goal }),
    base: flags.get("--base") ?? "origin/main",
    head: flags.get("--head") ?? "HEAD",
    live,
    rerun,
    allow,
    file: file ? resolve(cwd, file) : undefined,
  } as const;
}

const replay = (target: string, head: string, mode: string, goal?: string) =>
  `sentinela review --base ${target} --head ${head} --mode ${mode}` +
  (goal ? ` --diff-goal '${goal.replaceAll("'", "'\\''")}'` : "");

async function lookup(db: Client, id: string) {
  const {
    rows: [qa],
  } = await db.query(
    `SELECT scope,result FROM review.qa_jobs LEFT JOIN review.qa_reports USING(id) WHERE id=$1`,
    [id],
  );
  if (qa) {
    const { rows } = await db.query(
      "SELECT id,stage,outcome,elapsed_ms FROM telemetry.attempts WHERE run_id=$1 ORDER BY recorded_at,id",
      [id],
    );
    const { scope, result } = qa;
    return {
      status: "incomplete",
      requestId: scope.requestId,
      replay: replay(scope.target, scope.head, "browser", scope.diffGoal),
      qa: {
        id,
        regression: result?.regression,
        diffGoal: scope.diffGoal,
        status: result?.status ?? "pending-or-interrupted",
        cleanup: result?.cleanup,
        gallery:
          result?.gallery === "index.html" && result.dir
            ? resolve(result.dir, "index.html")
            : undefined,
        file: result?.dir && resolve(result.dir, "report.json"),
        attempts: rows.map((a) => a.id),
        notRun: scope.notRun,
        transfer: scope.transfer,
        target: scope.target,
        base: scope.base,
        head: scope.head,
        ledger: await qaLedger(
          db,
          rows.map((a) => a.id),
          scope.head,
        ),
      },
      next: "QA only. Inspect resources and charges before retrying. Use the model run UUID for findings.",
    };
  }
  const result = await saved(db, id);
  const scope = result.reports[0]?.scope;
  return {
    ...result,
    ...(scope?.requestId && {
      requestId: scope.requestId,
      replay: replay(scope.target, scope.head, scope.mode, scope.diffGoal),
    }),
  };
}

export async function local(argv: string[], cwd: string) {
  let format: Format = "terminal";
  try {
    if (argv.join(" ") === "--help" || argv.join(" ") === "review --help") return console.log(help);
    if (argv.some((flag, i) => flag === "--format" && argv[i + 1] === "json")) format = "json";
    const args = parseLocal(argv, cwd);
    format = args.format;
    const git = new LandingGit();
    const pins =
      args.id !== undefined
        ? undefined
        : { target: git.resolveCommit(args.base), head: git.resolveCommit(args.head) };
    const db = await connect(loadConfig(), "app");
    try {
      if (!pins || args.id !== undefined) {
        if (!args.id) throw new SetupError(help);
        const report = await withSignals(() => lookup(db, args.id));
        return console.log(render(report, format));
      }
      const requestId = randomUUID();
      const evidence = args.file ? { value: readEvidence(args.file) } : undefined;
      const policy = args.live
        ? {
            live: true as const,
            key: credential(),
            rerun: args.rerun,
            ...(args.allow && { sandbox: (await import("../qa/command.ts")).credentials() }),
          }
        : { live: false as const };
      console.error("Preparing private review…");
      const result = await withSignals((signal) =>
        new ReviewService(db, git).execute({
          ...pins,
          origin: "local",
          ...(args.diffGoal && { diffGoal: args.diffGoal }),
          requestId,
          repository,
          signal,
          policy,
          modes: [args.mode],
          ...(evidence && { evidence }),
        }),
      );
      console.log(
        render(
          {
            ...result,
            requestId,
            refs: { base: args.base, head: args.head },
            replay: replay(pins.target, pins.head, args.mode, args.diffGoal),
          },
          format,
        ),
      );
    } finally {
      await db.end();
    }
  } catch (error) {
    const next =
      error instanceof SetupError
        ? error.message
        : "Local review unavailable. Check PostgreSQL, npm run db:up and npm run db:migrate. Check the ledger before retrying paid operations.";
    if (format === "json") console.log(JSON.stringify({ status: "error", next }));
    else console.error(next);
    process.exitCode ??= 1;
  }
}
