import assert from "node:assert/strict";
import { test } from "node:test";
import { evidence, viewports } from "../src/qa/evidence.ts";
import { success } from "./qa-provider.ts";

const parse = (report: unknown) => evidence(JSON.stringify(report));

test("only bounded startup diagnostics on home infrastructure failures", () => {
  const report = {
    ...success,
    status: "inconclusive",
    stoppedAt: "home",
    invariant: "infrastructure",
    steps: [],
    captures: [],
    original: null,
    activations: [],
    startup: "connect",
    network: { checkout: 0, collector: 0, failedCollector: 0, blocked: 0 },
  };
  assert.deepEqual(parse(report), report);
  assert.throws(() => parse({ ...report, startup: "untrusted log" }));
  assert.throws(() => parse({ ...success, startup: "connect" }));
});

test("F01–F03 passes require the complete journey, original offer and both captures", () => {
  assert.deepEqual(viewports, { desktop: [1440, 900], mobile: [390, 844] });
  assert.deepEqual(parse(success), success);
  for (const change of [
    { steps: success.steps.slice(0, -1) },
    { steps: success.steps.toReversed() },
    { stoppedAt: "revoked" },
    { captures: ["home"] },
    { original: { ...success.original, fixtureOffer: false } },
    { original: { ...success.original, target: "other" } },
    { activations: success.activations.slice(0, -1) },
  ])
    assert.throws(() => parse({ ...success, ...change }), /Incomplete QA evidence/);
});

test("F03 requires pointer then keyboard attribution, and none before consent or after revocation", () => {
  for (const [i, activation] of success.activations.entries()) {
    for (const change of [
      { destinationMatched: false },
      { input: activation.input === "keyboard" ? "pointer" : "keyboard" },
      { attribution: activation.attribution === "valid" ? "absent" : "valid" },
      { attribution: "reused" },
      { attribution: "invalid" },
    ]) {
      const activations = success.activations.with(i, { ...activation, ...change });
      assert.throws(() => parse({ ...success, activations }), /Invalid checkout evidence/);
    }
  }
});

test("F01–F03 require six checkouts, three consented sends, one outage and no blocked requests", () => {
  for (const change of [
    { checkout: 5 },
    { checkout: 7 },
    { collector: 2 },
    { failedCollector: 0 },
    { failedCollector: 2 },
    { blocked: 1 },
  ]) {
    const network = { ...success.network, ...change };
    assert.throws(() => parse({ ...success, network }), /Incomplete QA evidence/);
  }
});

test("F03 keeps the duplicate keyboard observation at the stopped step, never as a completed step", () => {
  const activations = success.activations
    .slice(0, 4)
    .map((a, i) => (i === 3 ? { ...a, attribution: "reused" } : a));
  const failed = {
    ...success,
    status: "fail",
    steps: success.steps.slice(0, 4),
    stoppedAt: "accepted",
    invariant: "duplicate-click-id",
    activations,
    network: { blocked: 0, collector: 3, failedCollector: 0, checkout: 4 },
    consoleErrors: 0,
  };
  assert.deepEqual(parse(failed), failed);
  assert.throws(
    () => parse({ ...failed, steps: success.steps.slice(0, 5), stoppedAt: "collector-failure" }),
    /Invalid checkout evidence/,
  );
  assert.throws(() => parse({ ...failed, status: "inconclusive" }), /Incomplete QA evidence/);
});
