import assert from "node:assert/strict";
import { test } from "node:test";
import { readInput, validate } from "../src/evaluation/input.ts";
import { compare, score } from "../src/evaluation/score.ts";

test("Core counts each gold once and excludes matched non-Core from FP", () => {
  const data = readInput("test/fixtures/martian.json");
  assert.equal(data.suite, "martian");
  const c = data.cases[0];
  assert.ok(c);
  assert.throws(
    () => validate({ ...data, cases: [{ ...c, privateMarker: true }] }),
    (e) =>
      e instanceof Error &&
      /cases\.0.*field #6/.test(e.message) &&
      !e.message.includes("privateMarker"),
  );
  c.issues.push({ id: "also", text: "same gold", matches: ["discount"] });
  const result = score(data);
  assert.ok("tp" in result);
  assert.deepEqual([result.tp, result.fp, result.fn, result.score], [1, 1, 1, 0.5]);
  c.issues.push({ id: "foreign", text: "unknown reference", matches: ["other"] });
  assert.throws(() => validate(data), /matches/);
});

test("an unavailable eligible check is not removed from c-CRAB's denominator", () => {
  const data = readInput("test/fixtures/martian.json");
  const check = { id: "x", kind: "behavioral", original: "fail", human: "pass", candidate: "pass" };
  const input = validate({
    ...data,
    suite: "crab",
    cases: [
      {
        id: "a",
        revision: "a".repeat(40),
        review: ["comment"],
        checks: [check, { ...check, id: "y", candidate: "error" }],
      },
    ],
  });
  const result = score(input);
  assert.ok("eligible" in result);
  assert.deepEqual(
    [result.eligible, result.passed, result.errors, result.complete, result.score],
    [2, 1, 1, false, null],
  );
  assert.equal(input.suite, "crab");
  const c = input.cases[0];
  assert.ok(c);
  c.review = [];
  assert.throws(() => validate(input), /expected null/);
  for (const check of c.checks) check.candidate = null;
  assert.equal(score(validate(input)).score, 0);
});

test("Martian requires judgments in both directions and stops at the first malformed match", () => {
  const input = readInput("test/fixtures/martian.json");
  assert.equal(input.suite, "martian");
  const c = input.cases[0];
  assert.ok(c);
  const invalid = {
    ...c,
    issues: Array(1000).fill({ id: "x", text: "issue", matches: Array(1000).fill(42) }),
  };
  assert.throws(() => validate({ ...input, cases: [invalid] }), /issues.0.matches.0/);
  assert.throws(() => validate({ ...input, cases: [{ ...c, issues: [] }] }), /judgments/);
  c.review = [];
  assert.throws(() => validate(input), /empty review/);
  c.issues = [];
  assert.equal(score(validate(input)).score, 0);
});

test("window rollover, strict threshold, and paired counts for a zero-F1 case", () => {
  const input = readInput("test/fixtures/martian.json");
  assert.equal(input.suite, "martian");
  input.cases.push({
    id: "other",
    revision: "a".repeat(40),
    review: [],
    gold: [{ id: "x", category: "bug", critical: false }],
    issues: [],
  });
  const before = score(input);
  const prior = { id: "prior", version: "v1", score: 0.43, cases: before.cases };
  assert.equal(compare(before, [prior]).investigate, false);
  const window = compare(before, [...Array(10).fill(prior), { ...prior, score: 1 }]);
  assert.equal(window.sample, 10);
  assert.equal(window.vsMeanPP, -3);
  const justOver = compare(before, [{ ...prior, score: 0.4300000000002773 }]);
  assert.equal(justOver.investigate, true);
  assert.ok(justOver.vsApprovedPP !== null && justOver.vsApprovedPP < -3);
  const c = input.cases[1];
  assert.ok(c);
  c.review.push("noise");
  c.issues.push({ id: "new", text: "noise", matches: [] });
  const result = compare(score(validate(input)), [{ ...prior, score: 0.4 }]);
  assert.equal(result.investigate, true);
  assert.deepEqual(result.paired, [
    { id: "other", deltaPP: 0, counts: { tp: 0, fp: 1, fn: 0 }, newCriticalMisses: [] },
  ]);
});
