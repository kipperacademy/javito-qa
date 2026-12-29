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

test("interaction diagnostics are allowlisted and cannot replace checkpoint captures", () => {
  const failure = {
    ...success,
    status: "fail",
    steps: [],
    stoppedAt: "home",
    invariant: "interaction",
    interaction: "hero-link",
    failureCapture: "failure",
    original: null,
    activations: [],
    captures: [],
    network: { checkout: 0, collector: 0, failedCollector: 0, blocked: 0 },
  };
  assert.deepEqual(parse(failure), failure);
  const legacy = { ...failure, interaction: undefined, failureCapture: undefined };
  assert.equal(parse(legacy).status, "fail");
  for (const change of [
    { failureCapture: "../private" },
    { captures: ["failure"] },
    { captures: ["home"], original: success.original },
    { interaction: "private-marker" },
    { interaction: "faq" },
    { original: success.original },
    { interaction: "intro-link", original: { ...success.original, fixtureOffer: false } },
    { invariant: "hero" },
    { ...legacy, status: "inconclusive", invariant: "infrastructure", failureCapture: "failure" },
    {
      steps: ["home"],
      stoppedAt: "pricing",
      original: success.original,
      interaction: "hero-navigation",
    },
  ])
    assert.throws(() => parse({ ...failure, ...change }));
  assert.throws(() => parse({ ...success, failureCapture: "failure" }));
  assert.throws(() => parse({ ...success, interaction: "intro-link" }));
});

test("interaction diagnostics respect the checkout placement, input order and consent stage", () => {
  for (const [step, count, valid, invalid] of [
    ["undecided", 0, "intro-activation", "offer-activation"],
    ["refused", 1, "decline-consent", "accept-consent"],
    ["accepted", 2, "accept-consent", "offer-reachability"],
    ["accepted", 3, "offer-popup", "accept-consent"],
    ["accepted", 4, "offer-link", "offer-popup"],
    ["collector-failure", 4, "intro-popup", "offer-popup"],
    ["revoked", 5, "revoke-consent", "accept-consent"],
    ["revoked", 6, "intro-link", "open-consent"],
  ] as const) {
    const report = {
      ...success,
      status: "fail",
      invariant: "interaction",
      stoppedAt: step,
      interaction: valid,
      steps: success.steps.slice(0, success.steps.indexOf(step)),
      activations: success.activations.slice(0, count),
      network: {
        checkout: count,
        collector: Math.max(0, count - 2),
        failedCollector: Number(count >= 5),
        blocked: 0,
      },
    };
    assert.deepEqual(parse(report), report);
    assert.throws(() => parse({ ...report, interaction: invalid }));
    if (count === 3) {
      assert.throws(() => parse({ ...report, network: { ...report.network, collector: 0 } }));
      assert.throws(() => parse({ ...report, interaction: "intro-popup" }));
    }
  }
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
