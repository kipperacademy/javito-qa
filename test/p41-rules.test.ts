import assert from "node:assert/strict";
import { test } from "node:test";
import { evidence } from "../src/qa/evidence.ts";
import { success } from "./qa-provider.ts";

const parse = (report: unknown) => evidence(JSON.stringify(report));

test("F01–F03 retain stopped-step evidence without crediting later checkouts", () => {
  for (const [stoppedAt, blocked, collector, checkout] of [
    ["home", 1, 0, 0], // early request or SDK loader
    ["pricing", 0, 0, 0], // wrong installment count
    ["accepted", 0, 1, 2], // SDK read before storing the choice
    ["accepted", 1, 1, 2], // loader during the gesture
    ["revoked", 0, 5, 6], // capture despite a correctly unattributed checkout
  ] as const) {
    const failed = {
      ...success,
      status: "fail",
      steps: success.steps.slice(0, success.steps.indexOf(stoppedAt)),
      stoppedAt,
      invariant: stoppedAt === "pricing" ? "fixture-price" : "tracking-without-consent",
      captures: stoppedAt === "home" ? ["home"] : success.captures,
      activations: success.activations.slice(0, checkout),
      network: { blocked, collector, checkout, failedCollector: stoppedAt === "revoked" ? 1 : 0 },
    };
    assert.deepEqual(parse(failed), failed);
    assert.throws(
      () => parse({ ...failed, steps: [...failed.steps, stoppedAt] }),
      /Incomplete QA evidence/,
    );
    if (stoppedAt !== "revoked")
      assert.throws(
        () => parse({ ...failed, activations: success.activations }),
        /Invalid checkout evidence/,
      );
  }
});

test("F03 distinguishes collector traffic from checkout counts and bounds outage evidence", () => {
  for (const collector of [3, 6]) {
    const report = { ...success, network: { ...success.network, collector } };
    assert.deepEqual(parse(report), report);
  }
  const interrupted = {
    ...success,
    status: "inconclusive",
    stoppedAt: "collector-failure",
    steps: success.steps.slice(0, 5),
    invariant: "interception",
    activations: success.activations.slice(0, 5),
    network: { blocked: 0, collector: 4, failedCollector: 1, checkout: 5 },
  };
  assert.deepEqual(parse(interrupted), interrupted);
  const network = { ...interrupted.network, failedCollector: 5 };
  assert.throws(() => parse({ ...interrupted, network }), /Incomplete QA evidence/);
});
