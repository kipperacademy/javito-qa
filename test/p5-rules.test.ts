import assert from "node:assert/strict";
import { test } from "node:test";
import { summary } from "../src/evaluation/history.ts";
import { readInput, validate } from "../src/evaluation/input.ts";
import { compare, score } from "../src/evaluation/score.ts";

const full = { ...readInput("test/fixtures/martian.json"), mode: "full", origin: "internal" };
const revision = "a".repeat(40);
const check = { id: "a", kind: "behavioral", original: "fail", human: "pass", candidate: "pass" };
const partial = { id: "partial", revision, review: ["fix"], checks: [check] };
const crab = { ...full, suite: "crab", cases: [partial] };

test("Core micro F1 uses case-local gold and judged links, not review text or case averages", () => {
  const cases = [
    {
      id: "first",
      revision,
      review: ["one comment"],
      gold: [
        { id: "x", category: "security", critical: true },
        { id: "y", category: "test_gap", critical: false },
        { id: "z", category: "speculative", critical: false },
      ],
      issues: [
        { id: "multi", text: "two matches", matches: ["x", "y"] },
        { id: "neutral", text: "guess", matches: ["z"] },
        { id: "noise", text: "x", matches: [] },
      ],
    },
    {
      id: "second",
      revision,
      review: [],
      gold: [
        { id: "x", category: "bug", critical: true },
        { id: "doc", category: "doc_defect", critical: false },
      ],
      issues: [],
    },
  ];
  const result = score(validate({ ...full, cases }));
  assert.ok("tp" in result);
  assert.deepEqual([result.tp, result.fp, result.fn, result.criticalMisses], [2, 1, 2, 1]);
  assert.deepEqual([result.precision, result.recall, result.score], [2 / 3, 1 / 2, 4 / 7]);
  assert.deepEqual(result.cases[0]?.unmatched, ["noise"]);
  assert.deepEqual(result.cases[1]?.criticalMisses, ["x"]);
});

test("a different critical miss holds approval even when F1 and all counts stay flat", () => {
  const run = (found: string) =>
    score(
      validate({
        ...full,
        cases: [
          {
            id: "auth",
            revision,
            review: [found],
            gold: ["x", "y"].map((id) => ({ id, category: "security", critical: true })),
            issues: [{ id: "one", text: found, matches: [found] }],
          },
        ],
      }),
    );
  const before = run("x");
  assert.equal(before.score, 2 / 3);
  const history = [{ id: "previous", version: "v1", score: before.score, cases: before.cases }];
  assert.equal(compare(before, history).hold, false);
  const after = run("y");
  assert.equal(after.series, before.series);
  const result = compare(after, history);
  assert.equal(result.hold, true);
  assert.equal(result.investigate, false);
  assert.deepEqual(result.paired, [
    { id: "auth", deltaPP: 0, counts: { tp: 0, fp: 0, fn: 0 }, newCriticalMisses: ["x"] },
  ]);
});

test("c-CRAB weights eligible checks, including unchanged originals, and reports exclusions", () => {
  const checks = [
    check,
    { ...check, id: "b", candidate: "fail" },
    { ...check, id: "c", kind: "structural", candidate: "fail" },
    { ...check, id: "already", original: "pass" },
    { ...check, id: "unfixed", human: "fail" },
  ];
  const empty = {
    id: "empty",
    revision,
    review: [],
    checks: [{ ...check, kind: "structural", candidate: null }],
  };
  const result = score(validate({ ...crab, cases: [{ ...partial, checks }, empty] }));
  assert.ok("passed" in result);
  assert.deepEqual(
    [result.complete, result.passed, result.eligible, result.excluded, result.score],
    [true, 1, 4, 2, 1 / 4],
  );
  assert.deepEqual(result.behavioral, { passed: 1, eligible: 2, errors: 0, score: 0.5 });
  assert.deepEqual(result.structural, { passed: 0, eligible: 2, errors: 0, score: 0 });
  assert.deepEqual(result.cases[0]?.excluded, ["already", "unfixed"]);
  assert.equal(result.cases[1]?.score, 0);
});

test("unknown eligibility, missing evidence and no eligible checks cannot yield a score", () => {
  const run = (checks: unknown[]) => score(validate({ ...crab, cases: [{ ...partial, checks }] }));
  for (const [change, eligible] of [
    [{ original: "error" }, 1],
    [{ human: "error" }, 1],
    [{ candidate: null }, 2],
    [{ candidate: "error" }, 2],
  ] as const) {
    const result = run([check, { ...check, id: "lost", ...change }]);
    assert.ok("eligible" in result);
    assert.deepEqual(
      [result.complete, result.score, result.eligible, result.excluded],
      [false, null, eligible, 0],
    );
    assert.deepEqual(result.cases[0]?.errorChecks, ["lost"]);
    assert.match(summary(result) ?? "", /Incomplete/);
  }
  const none = run([{ ...check, human: "fail" }]);
  assert.deepEqual([none.complete, none.score], [false, null]);
  assert.match(summary(none) ?? "", /no eligible checks/);
});

test("history separates protocol and eligibility, not candidate outcomes, order or reviewer", () => {
  const other = { ...check, id: "b", human: "fail" };
  const run = { ...crab, cases: [{ ...partial, checks: [check, other] }] };
  const base = score(validate(run));
  assert.equal(summary(base), null);
  const candidate = score(
    validate({
      ...run,
      reviewer: { ...full.reviewer, version: "v2" },
      cases: [
        { ...partial, review: ["different"], checks: [other, { ...check, candidate: "fail" }] },
      ],
    }),
  );
  assert.equal(candidate.series, base.series);
  assert.notEqual(candidate.score, base.score);
  for (const change of [{ mode: "smoke" }, { origin: "replay" }, { origin: "fixture" }]) {
    const diagnostic = score(validate({ ...run, ...change }));
    assert.notEqual(diagnostic.series, base.series);
    assert.match(summary(diagnostic) ?? "", /Diagnostic only/);
  }
  for (const change of [
    { dataset: "0".repeat(64) },
    { engine: "other" },
    { environment: "other" },
    {
      cases: [
        {
          ...partial,
          checks: [
            { ...check, human: "fail" },
            { ...other, human: "pass" },
          ],
        },
      ],
    },
  ])
    assert.notEqual(score(validate({ ...run, ...change })).series, base.series);
});

test("only replay may report unclassified c-CRAB checks without inventing a kind", () => {
  const run = { ...crab, cases: [{ ...partial, checks: [{ ...check, kind: "unclassified" }] }] };
  assert.throws(() => validate(run), /behavioral or structural/);
  const result = score(validate({ ...run, origin: "replay" }));
  assert.ok("eligible" in result);
  assert.deepEqual(
    [result.behavioral.score, result.structural.score, result.unclassified.score],
    [null, null, 1],
  );
});

test("rolling comparisons warm up, drop the eleventh approval and flag either drop strictly over 3 pp", () => {
  const run = (passed: number) => {
    const checks = Array.from({ length: 100 }, (_, i) => ({
      ...check,
      id: `check${i}`,
      candidate: i < passed ? "pass" : "fail",
    }));
    return score(validate({ ...crab, cases: [{ ...partial, checks }] }));
  };
  const current = run(50);
  const compareTo = (...passes: number[]) =>
    compare(
      current,
      passes.map((passed, i) => {
        const result = run(passed);
        assert.equal(result.series, current.series);
        assert.equal(result.score, passed / 100);
        return { id: `run${i}`, version: `v${i}`, score: result.score, cases: result.cases };
      }),
    );
  const initial = compareTo();
  assert.deepEqual(
    [initial.sample, initial.mean, initial.approved, initial.vsMeanPP, initial.vsApprovedPP],
    [0, null, null, null, null],
  );
  const warm = compareTo(53, 53);
  assert.deepEqual(
    [warm.sample, warm.vsApprovedPP, warm.vsMeanPP, warm.investigate],
    [2, -3, -3, false],
  );
  const approvedOnly = compareTo(54, 50);
  assert.deepEqual(
    [approvedOnly.vsApprovedPP, approvedOnly.vsMeanPP, approvedOnly.investigate],
    [-4, -2, true],
  );
  const meanOnly = compareTo(50, ...Array(9).fill(54), 0);
  assert.deepEqual(
    [meanOnly.sample, meanOnly.vsApprovedPP, meanOnly.vsMeanPP, meanOnly.investigate],
    [10, 0, -3.6, true],
  );
});
