import assert from "node:assert/strict";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { Client } from "pg";
import { runLive } from "../src/qa/run.ts";
import { provider } from "./qa-provider.ts";

type CreateOptions = Parameters<ReturnType<typeof provider>["create"]>[0];
const base = "c".repeat(40);
const bundle = (sha: string) => ({
  dependencies: [{ path: "package.json", content: Buffer.from("{}") }],
  files: [{ path: `src/${sha}.ts`, content: Buffer.from("fixture") }],
  lockDigest: "pin",
});

function jobs(t: TestContext) {
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected request");
  });
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const db = new Client(); // Never connected; capture the accounting binds in memory.
  const runs = new Map<string, unknown[]>();
  const attempts: unknown[][] = [];
  t.mock.method(db, "query", async (sql: string, values: unknown[]) => {
    if (sql.includes("INSERT INTO telemetry.runs")) {
      const id = `run-${runs.size}`;
      runs.set(id, values);
      return { rows: [{ id }] };
    }
    assert.match(sql, /INSERT INTO telemetry.attempts/);
    attempts.push(values.slice(0, 4));
    return { rows: [] };
  });
  async function run(head: string, cancel = new AbortController().signal) {
    const credentials = { teamId: "team", projectId: "project", token: "fixture" };
    const report = await runLive(
      { db, credentials, cancel },
      42,
      head,
      base,
      bundle(head),
      () => bundle(base),
      { head, base },
    );
    t.after(() => rm(report.dir, { recursive: true, force: true }));
    return report;
  }
  return { run, runs, attempts };
}

test("concurrent pushes to one PR replay the same base in separate snapshots, reports and runs", async (t) => {
  const { run, runs, attempts } = jobs(t);
  const providers = new Map<string, ReturnType<typeof provider>>();
  t.mock.method(Sandbox, "create", async (options: CreateOptions) => {
    if (options.source?.type === "snapshot") {
      const sdk = providers.get(options.source.snapshotId);
      assert.ok(sdk);
      return sdk.create(options);
    }
    const sdk = provider("fail");
    const box = await sdk.create(options);
    const vm = box.currentSession();
    const snapshot = vm.snapshot.bind(vm);
    const snapshotId = `snapshot-${options.name}`;
    providers.set(snapshotId, sdk);
    vm.snapshot = async (opts) => ({ ...(await snapshot(opts)), snapshotId });
    return box;
  });
  const heads = ["a".repeat(40), "b".repeat(40)];
  const reports = await Promise.all(heads.map((head) => run(head)));
  assert.equal(new Set(reports.map((r) => r.dir)).size, 2);
  assert.equal(providers.size, 2);
  assert.equal(runs.size, 4);
  assert.equal(attempts.length, 6);
  assert.equal(new Set(attempts.map(([id]) => id)).size, 6);
  for (const [i, report] of reports.entries()) {
    const head = heads[i];
    const { dir } = report;
    const saved = JSON.parse(await readFile(join(dir, "report.json"), "utf8"));
    assert.equal(saved.head, head);
    assert.equal(saved.headRun.status, "fail");
    assert.equal(saved.baseRun.status, "pass");
    assert.equal(saved.headRun.folder, join(dir, `head-${head}`));
    assert.equal(saved.baseRun.folder, join(dir, `base-${base}`));
    assert.deepEqual((await readdir(saved.headRun.folder)).sort(), [
      "desktop-home.png",
      "mobile-home.png",
    ]);
    assert.deepEqual((await readdir(saved.baseRun.folder)).sort(), [
      "desktop-home.png",
      "desktop-price.png",
      "mobile-home.png",
      "mobile-price.png",
    ]);
    const sdk = providers.get(`snapshot-${saved.snapshotName}`);
    assert.ok(sdk);
    assert.deepEqual(
      sdk.events.filter((e) => e.includes(":upload:")),
      [
        "snapshot:upload:landing/package.json",
        `head:upload:landing/src/${head}.ts,tools/desktop/qa-driver.mjs,tools/mobile/qa-driver.mjs`,
        `base:upload:landing/src/${base}.ts,tools/desktop/qa-driver.mjs,tools/mobile/qa-driver.mjs`,
      ],
    );
    assert.equal(sdk.events.at(-1), "snapshot:expire");
    const marker = async (stage: string) =>
      JSON.parse(await readFile(join(dir, `qa_${stage}.json`), "utf8"));
    const tools = await marker("snapshot");
    const review = await marker("head");
    const replay = await marker("base");
    assert.deepEqual(runs.get(tools.runId), ["snapshot", null, null]);
    assert.deepEqual(runs.get(review.runId), ["review", 42, head]);
    assert.equal(replay.runId, review.runId);
    assert.deepEqual(
      attempts.filter(([, id]) => id === review.runId || id === tools.runId),
      [
        [saved.snapshotAttempt, tools.runId, "qa_snapshot", "succeeded"],
        [saved.headRun.attempt, review.runId, "qa_head", "failed"],
        [saved.baseRun.attempt, review.runId, "qa_base", "succeeded"],
      ],
    );
    assert.deepEqual(
      [tools.id, review.id, replay.id],
      [saved.snapshotAttempt, saved.headRun.attempt, saved.baseRun.attempt],
    );
  }
});

test("cancellation outranks late success when the provider ignores abort", async (t) => {
  const { run } = jobs(t);
  const controller = new AbortController();
  const sdk = provider();
  t.mock.method(Sandbox, "create", async (options: CreateOptions) => {
    const box = await sdk.create(options);
    if (options.source) controller.abort();
    return box;
  });
  const report = await run("a".repeat(40), controller.signal);
  const saved = JSON.parse(await readFile(join(report.dir, "report.json"), "utf8"));
  assert.equal(saved.headRun.status, "pass");
  assert.equal(saved.status, "inconclusive");
  assert.match(saved.next, /Cancelled/);
  assert.equal(saved.baseRun.reason, "Cancelled");
});

for (const side of ["head", "base"]) {
  test(`cancellation during ${side} transfer stops work but not cleanup or accounting`, async (t) => {
    const { run, attempts } = jobs(t);
    const controller = new AbortController();
    const sdk = provider("fail");
    let created = 0;
    t.mock.method(Sandbox, "create", async (options: CreateOptions) => {
      const box = await sdk.create(options);
      if (++created === (side === "head" ? 2 : 3)) {
        const vm = box.currentSession();
        t.mock.method(
          vm,
          "writeFiles",
          async (_files: unknown, { signal }: { signal: AbortSignal }) => {
            controller.abort();
            signal.throwIfAborted();
          },
        );
        const stop = vm.stop.bind(vm);
        t.mock.method(vm, "stop", async ({ signal }: { signal: AbortSignal }) => {
          signal.throwIfAborted();
          await stop();
        });
      }
      return box;
    });
    const report = await run("a".repeat(40), controller.signal);
    assert.equal(controller.signal.aborted, true);
    assert.equal(report.status, "inconclusive");
    assert.equal(report.cleanup, true);
    assert.deepEqual(sdk.events.slice(-4), [
      `${side}:create:"deny-all":0`,
      `${side}:stop`,
      `${side}:delete`,
      "snapshot:expire",
    ]);
    assert.deepEqual(
      attempts.map((a) => a.slice(2)),
      [
        ["qa_snapshot", "succeeded"],
        ...(side === "base" ? [["qa_head", "failed"]] : []),
        [`qa_${side}`, "cancelled"],
      ],
    );
    const saved = JSON.parse(await readFile(join(report.dir, "report.json"), "utf8"));
    assert.equal(saved[`${side}Run`].stoppedAt, "transfer");
    if (side === "head")
      assert.deepEqual(saved.baseRun, { status: "not run", reason: "Cancelled" });
  });
}
