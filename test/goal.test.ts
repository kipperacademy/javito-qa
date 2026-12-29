import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { collectGoal, consistentGoal, type GoalResult, planSchema } from "../src/qa/goal.ts";
import { compareRuns } from "../src/qa/regression.ts";
import { parseLocal } from "../src/review/local.ts";
import { assessed } from "../src/review/protocol.ts";
import { success } from "./qa-provider.ts";

const plan = planSchema.parse({
  route: "/",
  steps: [{ action: "heading", text: "Conheça os professores" }],
});
const ok: GoalResult = { status: "pass", steps: ["pass"], captures: [0, 1], video: true };
const fail: GoalResult = { ...ok, status: "fail", steps: ["fail"] };
const desktop = { ...success, device: "desktop" as const };
const mobile = { ...success, device: "mobile" as const };
const checks = { vitest: "pass", artifact: "pass", budget: "pass", playwright: "pass" };
const run = { checks, results: [desktop, mobile], extra: [ok, ok] };
test("diff-goal is one bounded data value and assessments must cite real changed anchors", () => {
  const parsed = parseLocal(["review", "--diff-goal", "  O título d'água  "]);
  assert.ok("diffGoal" in parsed);
  assert.equal(parsed.diffGoal, "O título d'água");
  for (const goal of [" ", "--live", "A\nB", "x".repeat(2001), "VERCEL_TOKEN=test", "\u001b[31m"])
    assert.throws(() => parseLocal(["review", "--diff-goal", goal]));
  assert.throws(() => parseLocal(["review", "--diff-goal", "one", "--diff-goal", "two"]));
  const result = (anchors: number[], verdict = "met") =>
    assessed(
      JSON.stringify({ findings: [], assessment: { verdict, reason: "Sem dados.", anchors } }),
      1,
    );
  assert.throws(() => result([2]));
  assert.throws(() => result([]));
  assert.equal(result([], "inconclusive").assessment.verdict, "inconclusive");
});
test("no selectors, offsite navigation, unbounded plans, or unsupported goal actions", () => {
  for (const p of [
    { ...plan, route: "https://example.com" },
    { ...plan, steps: new Array(7).fill(plan.steps[0]) },
    ...[
      { action: "visible", text: "x", selector: "body" },
      { action: "eval", text: "label" },
      { action: "click", text: "Done" },
      { action: "heading", text: "x".repeat(161) },
      { action: "heading", text: "sk-abc123456789" },
    ].map((s) => ({ ...plan, steps: [s] })),
  ])
    assert.equal(planSchema.safeParse(p).success, false);
  assert.ok(consistentGoal(ok, plan));
  for (const row of [
    { ...ok, steps: [] },
    { ...ok, captures: [0] },
    { ...ok, video: false },
    { ...ok, steps: fail.steps },
  ])
    assert.equal(consistentGoal(row, plan), false);
});
test("bad media can never support a positive assertion", async () => {
  const row = await collectGoal(plan, JSON.stringify(ok), "desktop", "/not-used", async () =>
    Readable.from([Buffer.alloc(320)]),
  );
  assert.equal(row.status, "inconclusive");
  assert.equal(row.video, false);
  assert.deepEqual(row.captures, []);
});
test("compare the same step and device, independently from a shared or earlier defect", () => {
  const broken = {
    ...desktop,
    status: "fail",
    steps: ["home"],
    stoppedAt: "pricing",
    invariant: "fixture-price",
  };
  const base = { ...run, results: [broken, mobile] };
  const head = { ...base, extra: [ok, fail] };
  const result = compareRuns(base, head, plan, true);
  assert.equal(result.status, "suspected");
  assert.equal(result.suspected, 1);
  assert.equal(result.incomplete, true);
  assert.deepEqual(
    result.rows.filter((r) => r.change === "suspected").map((r) => [r.device, r.area, r.step]),
    [["mobile", "journey", "1"]],
  );
  assert.equal(
    result.rows.find((r) => r.device === "desktop" && r.step === "pricing")?.change,
    "existing",
  );
  assert.equal(
    result.rows.find((r) => r.device === "desktop" && r.step === "accepted")?.head,
    "unknown",
  );
  assert.equal(compareRuns(run, base, plan, true).suspected, 1);
  assert.equal(compareRuns(base, head, plan, false).status, "inconclusive");
  assert.equal(compareRuns(undefined, run, plan, true).status, "inconclusive");
  assert.equal(compareRuns(run, run, null, true).status, "inconclusive");
  assert.equal(
    compareRuns(run, { ...run, checks: { ...checks, vitest: "nonzero" } }, plan, true).status,
    "inconclusive",
  );
});
