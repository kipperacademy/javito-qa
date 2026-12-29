import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { Client } from "pg";
import { SetupError } from "../src/config.ts";
import { runLive } from "../src/qa/run.ts";
import { browser, localBrowser, readEvidence } from "../src/review/browser.ts";
import { provider } from "./qa-provider.ts";
import { sample } from "./review-sample.ts";

const commits = { target: "a".repeat(40), base: "b".repeat(40), head: "c".repeat(40) };
const prPins = { ...commits, pr: 42 };
const { pr: _, ...report } = sample(prPins);
const local = {
  origin: "local",
  repository: "synthetic/repository",
  qaKey: "d".repeat(64),
  requestId: "55555555-5555-4555-8555-555555555555",
};
const pins = {
  ...commits,
  repository: local.repository,
  qaKey: local.qaKey,
  lock: report.versions.lock,
  equivalent: true,
};
const passing = { ...report, ...local, cancelled: false };

test("local browser binds scope and toolchain and strips private metadata from observations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "local-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "qa.json");
  writeFileSync(file, JSON.stringify(sample(prPins)));
  const expected = browser(file, prPins);
  assert.deepEqual(browser(file, { ...prPins, scenario: "club-offer" }), expected);
  assert.throws(() => browser(file, { ...prPins, scenario: "legacy-entry" }), /scenario/);
  assert.throws(() => localBrowser(readEvidence(file), pins), SetupError);
  const hybrid = { ...passing, pr: 42 };
  for (const value of [passing, hybrid]) {
    writeFileSync(file, JSON.stringify(value));
    assert.throws(() => browser(file, prPins), SetupError);
  }
  assert.deepEqual(localBrowser({ ...passing, next: "private", attempts: ["forged"] }, pins), {
    summary: expected,
    attempts: [report.snapshotAttempt, report.headRun.attempt],
    cancelled: false,
  });
  for (const change of [
    hybrid,
    { pr: undefined },
    { cancelled: undefined },
    { cancelled: true },
    { versions: undefined },
    { headRun: { ...report.headRun, attempt: report.snapshotAttempt } },
    { headRun: { ...report.headRun, results: [] } },
    { baseRun: { status: "not run", reason: "Cancelled" } },
    ...["origin", "repository", "qaKey", "target", "base", "head"].map((field) => ({
      [field]: "e".repeat(40),
    })),
    ...["image", "agentBrowser", "playwright", "lock"].map((field) => ({
      versions: { ...report.versions, [field]: "e".repeat(64) },
    })),
  ])
    assert.throws(() => localBrowser({ ...passing, ...change }, pins), SetupError);
});

test("local browser preserves bootstrap stops, cancellation and uncertain cleanup without a pass", () => {
  const { headRun, baseRun: _, versions: __, ...scope } = passing;
  const stopped = { ...scope, status: "inconclusive", stoppedAt: "provision", cleanup: false };
  const result = localBrowser(stopped, pins);
  assert.deepEqual(result.attempts, [report.snapshotAttempt]);
  assert.equal(result.summary.infrastructure.cleanup, false);
  assert.equal(result.summary.status, "inconclusive");
  assert.equal(localBrowser({ ...stopped, cancelled: true }, pins).cancelled, true);
  const cancelled = {
    ...passing,
    status: "inconclusive",
    cancelled: true,
    baseRun: { status: "not run", reason: "Cancelled" },
  };
  assert.equal(localBrowser(cancelled, pins).cancelled, true);
  assert.throws(() => localBrowser({ ...cancelled, cancelled: false }, pins), SetupError);
  const unavailable = {
    ...passing,
    status: "inconclusive",
    headRun: {
      sha: commits.head,
      status: "inconclusive",
      attempt: headRun.attempt,
      cleanup: true,
      stoppedAt: "build",
    },
    baseRun: { status: "not run", reason: "Equivalent base inputs unavailable" },
  };
  assert.throws(() => localBrowser(unavailable, pins), SetupError);
  assert.equal(
    localBrowser(unavailable, { ...pins, equivalent: false }).summary.status,
    "inconclusive",
  );
});

test("runLive uses one reserved local run for snapshot, head and equivalent replay", async (t) => {
  const { create } = provider("fail");
  t.mock.method(Sandbox, "create", create);
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected request");
  });
  const runId = "44444444-4444-4444-8444-444444444444";
  const db: Client = Object.create(Client.prototype);
  const attempts: unknown[][] = [];
  t.mock.method(db, "query", async (sql: string, values: unknown[]) => {
    assert.match(sql, /INSERT INTO telemetry.attempts/);
    attempts.push(values.slice(0, 3));
    return { rows: [] };
  });
  const credentials = { token: "fixture", teamId: "fixture", projectId: "fixture" };
  const bundle = { dependencies: [], files: [], lockDigest: pins.lock };
  const { route, fixture, flows, viewports, downstreamCheckout } = report;
  const raw = await runLive(
    { db, credentials, cancel: new AbortController().signal },
    { runId, driver: Buffer.from("// synthetic") },
    pins.head,
    pins.base,
    bundle,
    () => bundle,
    { ...commits, ...local, route, fixture, flows, viewports, downstreamCheckout },
  );
  t.after(() => rmSync(raw.dir, { recursive: true, force: true }));
  assert.equal(network.mock.callCount(), 0);
  assert.ok(!("pr" in raw));
  assert.equal("requestId" in raw && raw.requestId, local.requestId);
  const validated = localBrowser(raw, pins);
  assert.deepEqual(localBrowser(readEvidence(join(raw.dir, "report.json")), pins), validated);
  assert.equal(validated.cancelled, false);
  assert.equal(validated.summary.status, "suspected");
  assert.throws(() => localBrowser(raw, { ...pins, equivalent: false }), SetupError);
  assert.deepEqual(
    attempts,
    ["qa_snapshot", "qa_head", "qa_base"].map((stage, i) => [validated.attempts[i], runId, stage]),
  );
});
