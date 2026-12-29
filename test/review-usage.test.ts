import assert from "node:assert/strict";
import test from "node:test";
import { render } from "../src/review/render.ts";
import { type Meter, reviewUsage } from "../src/review/usage.ts";

const call = {
  id: "review",
  stage: "shadow_browser_discover",
  model: "openai/gpt-5.2",
  uncachedInput: "10099",
  cachedInput: "0",
  output: "165",
  usd: null,
  pricing: "unknown",
};
const plan = { ...call, id: "plan", stage: "qa_plan", uncachedInput: "8390", output: "108" };
const vm = {
  id: "snapshot",
  stage: "qa_snapshot",
  elapsed_ms: "64914",
  outcome: "succeeded",
  usd: null,
  pricing: "unknown",
};
const reports = [{ status: "reviewed", attempts: [call] }];

test("Astra tiers apply per call and count cached input toward the 272k threshold", () => {
  const astra = {
    ...call,
    model: "openai/gpt-6.3-astra",
    uncachedInput: "270000",
    cachedInput: "2000",
    output: "100",
  };
  const long = { ...astra, id: "long", cachedInput: "2001" };
  const usage = reviewUsage([{ status: "reviewed", attempts: [astra, long] }]);
  assert.equal(usage?.gatewayUsd, 2.1648 + 4.3276008);
});

test("historical browser cost combines the plan and inference with measured VMs and a CPU range", () => {
  const ledger = [
    plan,
    vm,
    {
      ...vm,
      id: "head",
      stage: "qa_head",
      cpuMs: "185083",
      memoryMbMs: "880672768",
      sandboxMs: "107504",
    },
    {
      ...vm,
      id: "base",
      stage: "qa_base",
      cpuMs: "182372",
      memoryMbMs: "901390336",
      sandboxMs: "110033",
    },
  ];
  const usage = reviewUsage(reports, { ledger, attempts: ledger.map((row) => row.id) });
  assert.ok(usage);
  assert.deepEqual(usage.tokens, { total: 18762, input: 18489, cached: 0, output: 273 });
  assert.equal(usage.gatewayUsd, 0.03617775);
  assert.deepEqual(usage.usd, { min: 0.066204617, max: 0.07543683 });
  assert.equal(usage.pricing, "estimate");
  assert.equal(usage.sandboxes, 3);
});

test("verification, failures and cache reads count once; receipts override fallback rates", () => {
  const verified = {
    ...call,
    id: "verify",
    stage: "shadow_browser_verify",
    outcome: "failed",
    cachedInput: "5",
    usd: "0.00008",
    pricing: "receipt",
  };
  const first = { ...call, usd: "0.00112", pricing: "receipt" };
  const usage = reviewUsage([{ status: "failed", attempts: [first, verified, verified] }]);
  assert.equal(usage?.calls, 2);
  assert.equal(usage?.tokens.total, 20533);
  assert.equal(usage?.pricing, "receipt");
  assert.deepEqual(usage?.usd, { min: 0.0012, max: 0.0012 });
});

test("missing attempts, missing token splits and interrupted provisioning do not yield a misleading total", () => {
  const missing = reviewUsage(reports, { ledger: [vm], attempts: [vm.id, plan.id] });
  assert.equal(missing?.tokens.total, null);
  assert.equal(missing?.usd, null);
  for (const row of [
    { ...call, cachedInput: null },
    { ...call, model: "unknown" },
    { ...vm, outcome: "failed" },
  ]) {
    const result = reviewUsage(reports, { ledger: [{ ...row, id: "other" }] });
    assert.equal(result?.pricing, "unknown");
    assert.equal(result?.usd, null);
  }
  const billed: Meter = { ...plan, output: null, usd: "0", pricing: "receipt" };
  const partial = reviewUsage([], { ledger: [billed] });
  assert.equal(partial?.tokens.total, null);
  assert.deepEqual(partial?.usd, { min: 0, max: 0 });
  assert.equal(reviewUsage([]), undefined);
});

test("human QA-only reports include tokens and price, never a charge on preflight", () => {
  const data = { status: "incomplete", qa: { ledger: [plan, vm], attempts: [plan.id, vm.id] } };
  for (const format of ["terminal", "actions", "markdown"] as const) {
    const text = render(data, format);
    assert.match(text, /Tokens: 8.498/);
    assert.match(text, /Custo estimado: .*IA: .*Sandbox:/);
  }
  assert.equal(JSON.parse(render({ ...data, status: "preflight" }, "json")).usage, undefined);
});
