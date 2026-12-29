import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { SetupError } from "../config.ts";
import { prepare } from "../index/commands.ts";
import type { planFlows } from "../index/flows.ts";
import { LandingGit } from "../index/git.ts";
import { inputs } from "./inputs.ts";
import { type Credentials, runLive } from "./run.ts";
import { agentBrowser, image, playwright } from "./sandbox.ts";

const usage =
  "Usage: npm run qa -- origin/main|TARGET_SHA HEAD_SHA [--live PR_NUMBER]. Use full 40-character lowercase commit SHAs. Use origin/main only for local preflight without --live.";
export function credentials(): Credentials {
  let file: NodeJS.ProcessEnv;
  try {
    file = parseEnv(readFileSync(".env", "utf8"));
  } catch {
    throw new SetupError(
      "Cannot read .env. Check permissions or run npm run setup on a new install.",
    );
  }
  function value(name: string) {
    const field = file[name];
    if (!field || !/^[\x21-\x7e]{1,512}$/.test(field))
      throw new SetupError(
        "Check " +
          name +
          " in the local .env. Set VERCEL_TOKEN, VERCEL_ORG_ID and VERCEL_PROJECT_ID before --live.",
      );
    return field;
  }
  return {
    token: value("VERCEL_TOKEN"),
    teamId: value("VERCEL_ORG_ID"),
    projectId: value("VERCEL_PROJECT_ID"),
  };
}
export function qaScope(result: Awaited<ReturnType<typeof planFlows>>) {
  const { head } = result;
  return {
    target: result.target,
    head,
    base: result.base,
    route: "/",
    scenario: result.scenario,
    baseScenario: result.baseScenario,
    inactive: result.inactive,
    fixture: "preview / CLUB_OFFER_MODE=fixture / intercepted collector",
    flows: result.selected
      .filter((f) => f.smoke)
      .map(({ id, expected, matched, missingAnchors }) => ({
        id,
        expected,
        matched,
        missingAnchors,
      })),
    coverage: {
      advice: result.next,
      excludedChanges: result.excludedChanges,
      unmappedCount: result.unmapped.length,
      unavailableCount: result.changes.filter((c) => c.unavailable).length,
      gaps: result.selected
        .filter((f) => f.missingAnchors.length)
        .map(({ id, missingAnchors }) => ({ id, missingAnchors })),
    },
    viewports: result.smoke.viewports,
    notRun: result.selected.filter((f) => !f.smoke).map((f) => f.id),
    skipped: result.skipped,
    broadenedBy: result.broadenedBy,
    registryMatchesHead: result.registryMatchesHead,
    downstreamCheckout: "not tested",
    planCommand: `npm run flows -- ${result.target} ${head}`,
  };
}

export function prepareQA(args: string[]) {
  const [target, head, flag, number] = args;
  if (!target || (target !== "origin/main" && !/^[a-f0-9]{40}$/.test(target)))
    throw new SetupError(`Invalid TARGET_SHA. ${usage}`);
  if (!head || !/^[a-f0-9]{40}$/.test(head)) throw new SetupError(`Invalid HEAD_SHA. ${usage}`);
  if (
    args.length !== 2 &&
    (args.length !== 4 ||
      flag !== "--live" ||
      !number ||
      !/^[1-9]\d{0,9}$/.test(number) ||
      Number(number) > 2147483647)
  )
    throw new SetupError(`Expected --live and a positive PR_NUMBER (1–2147483647). ${usage}`);
  if (flag && target === "origin/main")
    throw new SetupError(
      "Live QA requires a pinned TARGET_SHA. Run preflight without --live and review the printed head and merge base before transfer.",
    );
  const auth = flag ? credentials() : undefined;
  const plan = prepare("flows", [target, head]);
  return async (db: Parameters<typeof plan>[0]) => {
    const result = await plan(db);
    if (!("selected" in result)) throw new SetupError("Missing flow plan. Check local migrations.");
    const git = new LandingGit();
    const bundle = inputs(git, head);
    const scope = qaScope(result);
    if (!auth)
      return {
        status: "preflight only, not run",
        files: bundle.files.length,
        registryInputs: bundle.dependencies.map(({ path }) => path),
        lock: bundle.lockDigest,
        image,
        agentBrowser,
        playwright,
        next:
          result.next +
          " After approval to upload head and merge base " +
          result.base +
          " and incur Vercel charges, set local .env credentials and run npm run qa -- " +
          result.target +
          " " +
          head +
          " --live PR_NUMBER",
        ...scope,
      };
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      console.error("Cancelling QA; waiting for sandbox cleanup…");
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const report = await runLive(
        { db, credentials: auth, cancel: controller.signal },
        Number(number),
        head,
        result.base,
        bundle,
        () => inputs(git, result.base),
        scope,
      );
      if (controller.signal.aborted) process.exitCode = 130;
      else if (report.status !== "pass") process.exitCode = 2;
      return report;
    } catch (error) {
      if (controller.signal.aborted) process.exitCode = 130;
      if (error instanceof SetupError) throw error;
      throw new SetupError(
        "QA incomplete. Check local storage, ledger and Vercel resources before retrying; charges may apply.",
      );
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  };
}
