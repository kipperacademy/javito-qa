import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox, type Session, type Snapshot } from "@vercel/sandbox";
import type { Client } from "pg";
import { type Attempt, recordAttempt, startRun } from "../accounting.ts";
import { SetupError } from "../config.ts";
import type { inputs } from "./inputs.ts";
import { bootstrap, CommandFailure, exercise, image, type Progress } from "./sandbox.ts";
import { transport } from "./transport.ts";

export type Credentials = { token: string; teamId: string; projectId: string };
type Bundle = ReturnType<typeof inputs>;
type Job = { db: Client; credentials: Credentials; cancel: AbortSignal };
const timeout = 25 * 60 * 1000;
function meters(vm: Session): NonNullable<Attempt["sandbox"]> {
  const time = vm.duration;
  const cpu = vm.activeCpuUsageMs;
  const transfer = vm.networkTransfer;
  return {
    ...(time === undefined
      ? {}
      : { runtimeMs: Math.round(time), memoryMbMs: Math.round(time * vm.memory) }),
    ...(cpu === undefined ? {} : { cpuMs: Math.round(cpu) }),
    ...(transfer
      ? {
          other: {
            ingress: { quantity: transfer.ingress, unit: "bytes" },
            egress: { quantity: transfer.egress, unit: "bytes" },
          },
        }
      : {}),
  };
}
type Action<T> = (vm: Session, signal: AbortSignal, progress: Progress) => Promise<T>;

// One immutable attempt per VM, including failed provisioning. Cleanup uses its own deadline.
async function attempt<T extends { status?: string; snapshot?: Snapshot }>(
  job: Job,
  dir: string,
  runId: string,
  stage: string,
  snapshotId: string | undefined,
  action: Action<T>,
) {
  job.cancel.throwIfAborted();
  const id = randomUUID();
  const start = performance.now();
  let step = "provision";
  const progress = (s: string) => {
    step = s;
    console.error(`${stage}: ${s}…`);
  };
  progress(step);
  const signal = AbortSignal.any([job.cancel, AbortSignal.timeout(timeout)]);
  let box: Sandbox | undefined;
  let vm: Session | undefined;
  let result: T | undefined;
  let exitCode: number | undefined;
  const name = `jv-${id.replaceAll("-", "")}`;
  // Persist the reconciliation key before the very first request, even on SIGKILL.
  await writeFile(join(dir, `${stage}.json`), JSON.stringify({ id, runId, name }), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  let cleanup = false;
  try {
    box = await Sandbox.create({
      ...transport(job.credentials),
      name,
      ...(snapshotId === undefined
        ? { image, networkPolicy: "allow-all" as const }
        : {
            source: { type: "snapshot" as const, snapshotId },
            networkPolicy: "deny-all" as const,
          }),
      persistent: false,
      ports: [],
      timeout,
      resources: { vcpus: 4 },
      signal,
    });
    vm = box.currentSession();
    cleanup = true;
    if (
      box.persistent ||
      vm.routes.length ||
      (snapshotId !== undefined && vm.sourceSnapshotId !== snapshotId)
    )
      throw Error("Unexpected sandbox");
    result = await action(vm, signal, progress);
  } catch (error) {
    if (error instanceof CommandFailure) exitCode = error.code;
    // Never reflect command output, environment, provider URLs or exceptions into a report.
  } finally {
    if (vm && !result?.snapshot) {
      try {
        await vm.stop({ signal: AbortSignal.timeout(30000) });
      } catch {
        cleanup = false;
      }
    }
    if (box) {
      const lostSnapshot = step === "snapshot" && !result?.snapshot;
      if (lostSnapshot) cleanup = false;
      try {
        await box.delete({
          signal: AbortSignal.timeout(30000),
          deleteOrphanSnapshots: lostSnapshot,
        });
      } catch {
        cleanup = false;
      }
    }
  }
  const elapsedMs = Math.round(performance.now() - start);
  const outcome = job.cancel.aborted
    ? "cancelled"
    : !cleanup || !result || (result.status && result.status !== "pass")
      ? "failed"
      : "succeeded";
  try {
    await recordAttempt(job.db, {
      id,
      runId,
      stage,
      outcome,
      elapsedMs,
      ...(vm ? { sandbox: meters(vm) } : {}),
    });
  } catch {
    await result?.snapshot?.delete({ signal: AbortSignal.timeout(30000) }).catch(() => {});
    throw new SetupError(
      "QA accounting write failed. Charges may apply. Check local PostgreSQL and reconcile Vercel usage before retrying. Attempt: " +
        id,
    );
  }
  return { id, name, result, step, cleanup, exitCode };
}

function bootstrapHelp(step: string) {
  switch (step) {
    case "node-version":
    case "system-packages":
      return "Check the Node 26 image and DNF packages before retrying.";
    case "agent-browser-install":
      return "Check global npm prefix permissions, agent-browser version and registry access.";
    case "playwright-project":
      return "Check that the sandbox can create a fresh tools directory for the npm project.";
    case "playwright-install":
      return "Check the writable npm project, package versions and registry availability before retrying.";
    case "browser-path":
      return "Check the pinned Playwright headless shell installation and executable permissions.";
    case "playwright-chromium":
      return "Check browser download availability and sandbox disk space before retrying.";
    case "browser-open":
    case "browser-version":
    case "browser-close":
      return "Check Chrome launch and agent-browser compatibility in the clean image.";
    case "registry-policy":
    case "offline-policy":
      return "Check Vercel network policy support. Do not relax isolation to retry.";
    case "dependency-transfer":
      return "Check that the sandbox can create a fresh writable landing directory and receive manifest files before retrying.";
    case "dependency-install":
      return "Check the reviewed workspace manifests, lockfile and registry access before retrying.";
    default:
      return "Check Vercel access, quota and snapshot support before retrying.";
  }
}

export async function runLive(
  job: Job,
  pr: number,
  head: string,
  base: string,
  bundle: Bundle,
  baseInputs: () => Bundle,
  scope: object,
) {
  const dir = await mkdtemp(join(tmpdir(), "sentinela-qa-"));
  console.error(`Private QA evidence: ${dir}`);
  const snapshotRun = await startRun(job.db, { kind: "snapshot" });
  const tools = await attempt(
    job,
    dir,
    snapshotRun,
    "qa_snapshot",
    undefined,
    (vm, signal, progress) => bootstrap(vm, bundle, signal, progress),
  );
  const shared = tools.result;
  const common = { ...scope, pr, dir, snapshotAttempt: tools.id, snapshotName: tools.name };
  async function save<T extends { status: string; cleanup: boolean; next: string }>(summary: T) {
    const { status, cleanup, next, ...details } = summary;
    const report = {
      status,
      cleanup,
      next: job.cancel.aborted
        ? "Cancelled. Check the recorded attempts and reconcile Vercel resources before retrying."
        : next,
      ...(!shared && { stoppedAt: tools.step, exitCode: tools.exitCode }),
      ...common,
      ...details,
    };
    await writeFile(join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    return report;
  }
  if (!shared)
    return save({
      status: "inconclusive",
      cleanup: tools.cleanup,
      next: tools.cleanup
        ? bootstrapHelp(tools.step)
        : "Provisioning or cleanup unconfirmed. Check snapshotName and charges in Vercel before retrying.",
    });
  const review = async (runId: string, side: "head" | "base", sha: string, source: Bundle) => {
    const folder = join(dir, `${side}-${sha}`);
    await mkdir(folder, { mode: 0o700 });
    const run = await attempt(
      job,
      dir,
      runId,
      `qa_${side}`,
      shared.snapshot.snapshotId,
      (vm, signal, progress) => exercise(vm, source, folder, signal, progress),
    );
    return {
      sha,
      folder,
      attempt: run.id,
      name: run.name,
      cleanup: run.cleanup,
      ...(run.result ?? { status: "inconclusive", stoppedAt: run.step, exitCode: run.exitCode }),
    };
  };
  let cleanup = tools.cleanup;
  type Review = Awaited<ReturnType<typeof review>>;
  let headRun: Review | undefined;
  let baseRun: Review | undefined;
  try {
    if (cleanup && !job.cancel.aborted) {
      const runId = await startRun(job.db, { kind: "review", pr, headSha: head });
      headRun = await review(runId, "head", head, bundle);
      if (headRun.status !== "pass" && headRun.cleanup && !job.cancel.aborted) {
        let source: Bundle | undefined;
        try {
          source = baseInputs();
        } catch (error) {
          if (!(error instanceof SetupError)) throw error;
        }
        if (source && source.lockDigest === bundle.lockDigest)
          baseRun = await review(runId, "base", base, source);
      }
    }
  } finally {
    try {
      await shared.snapshot.delete({ signal: AbortSignal.timeout(30000) });
    } catch {
      cleanup = false;
    }
  }
  cleanup = cleanup && (headRun?.cleanup ?? true) && (baseRun?.cleanup ?? true);
  const status = cleanup && !job.cancel.aborted && headRun ? headRun.status : "inconclusive";
  return save({
    status,
    cleanup,
    versions: shared.versions,
    headRun,
    baseRun: baseRun ?? {
      status: "not run",
      reason: job.cancel.aborted
        ? "Cancelled"
        : headRun?.status === "pass"
          ? "No unexpected result"
          : !headRun?.cleanup
            ? "Cleanup unconfirmed"
            : "Equivalent base inputs unavailable",
    },
    next: !cleanup
      ? "Cleanup unconfirmed. Check Vercel for resources by name and reconcile charges before retrying."
      : status === "pass"
        ? "Inspect private evidence and remaining coverage. This is not release approval."
        : baseRun
          ? "Inspect failed steps and compare the fresh base replay. Check infrastructure and fixtures before attributing a regression."
          : "No base comparison. Inspect recorded steps and baseRun.reason before retrying. Do not infer a regression.",
  });
}
