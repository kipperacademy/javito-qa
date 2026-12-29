import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import type { Client } from "pg";
import { SetupError } from "../config.ts";
import type { Mode, Selection } from "./material.ts";
import { ReviewService, repository, saved } from "./service.ts";

const usage =
  "Usage: npm run review -- PR_NUMBER TARGET_SHA HEAD_SHA [--context | --compare] [--qa FILE] [--live [--rerun]]; or npm run review -- show RUN_UUID.";
export const reviewHelp = `${usage}

Default: local preflight only. Use 40-character lowercase Git SHAs.
--context adds indexed evidence. --qa FILE includes context and a matching private QA report.
--compare compares diff and context, plus browser evidence if supplied.
--live sends source to AI Gateway and may incur charges. --rerun repeats every selected arm.
show reads one private report. See docs/review.md for coverage and retry guidance.`;
const oid = /^[a-f0-9]{40}$/;

export function credential() {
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

export function exitStatus(status: string) {
  if (status === "cancelled") process.exitCode = 130;
  else if (["partial", "incomplete"].includes(status)) process.exitCode = 2;
}

export async function withSignals<T extends { status: string }>(
  execute: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    process.exitCode = 130;
    console.error("Cancelling review; checking the ledger…");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const result = await execute(controller.signal);
    if (!controller.signal.aborted) exitStatus(result.status);
    return result;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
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
    return async (db: Client) => withSignals(() => saved(db, id));
  }
  const { selection, live, rerun } = parseReview(args);
  const policy = live
    ? { live: true as const, key: credential(), rerun }
    : { live: false as const };
  return async (db: Client) => {
    console.error("Preparing local shadow review…");
    return withSignals((signal) =>
      new ReviewService(db).execute({
        ...selection,
        origin: "pr",
        repository,
        requestId: randomUUID(),
        signal,
        policy,
      }),
    );
  };
}
