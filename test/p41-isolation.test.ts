import assert from "node:assert/strict";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { Client } from "pg";
import { runLive } from "../src/qa/run.ts";
import { provider } from "./qa-provider.ts";

type CreateOptions = Parameters<ReturnType<typeof provider>["create"]>[0];
const head = "a".repeat(40);
const base = "b".repeat(40);
const file = (path: string) => ({ path, content: Buffer.from("fixture") });
const manifests = [file("package.json"), file("package-lock.json")];
const workspace = {
  lockDigest: "workspace",
  dependencies: [...manifests, file("scripts/domutils-compat/package.json")],
  files: [file("scripts/domutils-compat/index.js")],
};

function jobs(t: TestContext) {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected network request");
  });
  t.after(() => assert.equal(fetch.mock.callCount(), 0));
  const db = new Client(); // Never connected.
  const attempts: unknown[][] = [];
  let runs = 0;
  t.mock.method(db, "query", async (sql: string, values: unknown[]) => {
    if (sql.includes("INSERT INTO telemetry.runs")) return { rows: [{ id: `run-${++runs}` }] };
    assert.match(sql, /INSERT INTO telemetry.attempts/);
    attempts.push(values.slice(0, 4));
    return { rows: [] };
  });
  async function run(
    projectId: string,
    baseInputs: () => typeof workspace,
    cancel = new AbortController().signal,
  ) {
    const credentials = { projectId, teamId: "team", token: "fixture" };
    const report = await runLive(
      { db, credentials, cancel },
      70,
      head,
      base,
      workspace,
      baseInputs,
      { head, base },
    );
    t.after(() => rm(report.dir, { recursive: true, force: true }));
    return JSON.parse(await readFile(join(report.dir, "report.json"), "utf8"));
  }
  return { run, attempts };
}

test("cancelling Playwright install cannot cancel or inherit a concurrent replay of the same revisions", async (t) => {
  const { run, attempts } = jobs(t);
  const controller = new AbortController();
  const interrupted = provider();
  const replay = provider("fail");
  let installSignal: AbortSignal | undefined;
  t.mock.method(Sandbox, "create", async (options: CreateOptions) => {
    if ("projectId" in options && options.projectId === "replay") return replay.create(options);
    const box = await interrupted.create(options);
    const vm = box.currentSession();
    const command = vm.runCommand.bind(vm);
    t.mock.method(
      vm,
      "runCommand",
      async (opts: Parameters<typeof command>[0] & { signal: AbortSignal }) => {
        const handle = await command(opts);
        if (opts.cmd === "npm" && opts.args.includes("--prefix")) {
          installSignal = opts.signal;
          controller.abort();
          installSignal.throwIfAborted();
        }
        return handle;
      },
    );
    return box;
  });
  const [cancelled, completed] = await Promise.all([
    run("cancel", assert.fail, controller.signal),
    run("replay", () => workspace),
  ]);
  assert.equal(installSignal?.aborted, true);
  assert.equal(cancelled.status, "inconclusive");
  assert.equal(cancelled.stoppedAt, "playwright-install");
  assert.match(cancelled.next, /Cancelled/);
  assert.equal(cancelled.cleanup, true);
  assert.deepEqual(interrupted.events.slice(-2), ["snapshot:stop", "snapshot:delete"]);
  assert.ok(!interrupted.events.some((e) => e.includes(":upload:")));
  assert.notEqual(cancelled.dir, completed.dir);
  assert.deepEqual((await readdir(cancelled.dir)).sort(), ["qa_snapshot.json", "report.json"]);
  assert.equal(completed.headRun.status, "fail");
  assert.equal(completed.baseRun.status, "pass");
  assert.equal(completed.cleanup, true);
  assert.equal(replay.events.at(-1), "snapshot:expire");
  assert.equal(attempts.length, 4);
  assert.equal(new Set(attempts.map(([id]) => id)).size, 4);
  const marker = async (dir: string, stage: string) =>
    JSON.parse(await readFile(join(dir, `${stage}.json`), "utf8"));
  const cancelledRun = (await marker(cancelled.dir, "qa_snapshot")).runId;
  const toolsRun = (await marker(completed.dir, "qa_snapshot")).runId;
  const review = (await marker(completed.dir, "qa_head")).runId;
  assert.equal(new Set([cancelledRun, toolsRun, review]).size, 3);
  assert.deepEqual(
    attempts.filter(([, runId]) => runId === cancelledRun),
    [[cancelled.snapshotAttempt, cancelledRun, "qa_snapshot", "cancelled"]],
  );
  assert.deepEqual(
    attempts.filter(([, runId]) => runId !== cancelledRun),
    [
      [completed.snapshotAttempt, toolsRun, "qa_snapshot", "succeeded"],
      [completed.headRun.attempt, review, "qa_head", "failed"],
      [completed.baseRun.attempt, review, "qa_base", "succeeded"],
    ],
  );
});

test("a workspace snapshot cannot be replayed against a legacy lock", async (t) => {
  const { run, attempts } = jobs(t);
  const sdk = provider("fail");
  t.mock.method(Sandbox, "create", sdk.create);
  const legacy = t.mock.fn(() => ({
    lockDigest: "legacy",
    dependencies: manifests,
    files: [file("src/legacy.ts")],
  }));
  const report = await run("mismatch", legacy);
  assert.equal(legacy.mock.callCount(), 1);
  assert.equal(report.headRun.status, "fail");
  assert.deepEqual(report.baseRun, {
    status: "not run",
    reason: "Equivalent base inputs unavailable",
  });
  assert.deepEqual(
    attempts.map((a) => a.slice(2)),
    [
      ["qa_snapshot", "succeeded"],
      ["qa_head", "failed"],
    ],
  );
  assert.deepEqual(
    sdk.events.filter((e) => e.includes(":upload:")),
    [
      "snapshot:upload:landing/package.json,landing/package-lock.json,landing/scripts/domutils-compat/package.json",
      "head:upload:landing/scripts/domutils-compat/index.js,tools/desktop/qa-driver.mjs,tools/mobile/qa-driver.mjs",
    ],
  );
  assert.equal(sdk.events.at(-1), "snapshot:expire");
  assert.ok(!(await readdir(report.dir)).some((f) => f.includes("base")));
});
