import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { readInput } from "../src/evaluation/input.ts";

const root = join(import.meta.dirname, "..");
const fixture = join(root, "test/fixtures/martian.json");
const filename = "supplied reviews.json";

function operator(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "sentinela-evaluate-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, filename);
  return (input: unknown, expected: RegExp | 0 | 2, ...args: string[]) => {
    const supplied = JSON.stringify(input);
    writeFileSync(file, supplied);
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        ...["src", "node_modules", "package.json"].map(
          (path) => `--allow-fs-read=${join(root, path)}`,
        ),
        `--allow-fs-read=${file}`,
        join(root, "src/cli.ts"),
        "evaluate",
        ...(args.length ? args : ["score", file]),
      ],
      { cwd, env: {}, encoding: "utf8", timeout: 30000 },
    );
    assert.ifError(result.error);
    assert.equal(readFileSync(file, "utf8"), supplied);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker|\n\s+at |\.env/);
    assert.equal(result.status, expected instanceof RegExp ? 1 : expected, result.stderr);
    if (expected instanceof RegExp) {
      assert.equal(result.stdout, "");
      assert.match(result.stderr, expected);
      return;
    }
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
}

test("evaluate CLI: correct usage and a Martian judgment, then repeat the same score", (t) => {
  const run = operator(t);
  const input = readInput(fixture);
  assert.equal(input.suite, "martian");
  const item = input.cases[0];
  const issue = item?.issues[0];
  assert.ok(item && issue);
  item.review[0] = "private-marker review";
  issue.text = "private-marker issue";
  run(input, /score FILE.*record FILE.*show RUN_UUID.*accept RUN_UUID/, "score");
  for (const command of ["show", "accept"]) {
    run(input, /Invalid RUN_UUID.*record FILE/, command, "private-marker");
  }
  issue.matches = ["foreign"];
  run(input, /cases\.0\.issues\.0\.matches.*golden IDs.*retry/, "record", filename);
  issue.matches = ["discount"];
  const report = run(input, 0);
  assert.equal(report.metric, "core-f1-v1");
  assert.equal(report.complete, true);
  assert.equal(report.score, 0.5);
  assert.match(report.next, /Diagnostic only/);
  assert.deepEqual(run(input, 0), report);
});

test("evaluate CLI: correct an empty review, restore missing c-CRAB evidence and retry", (t) => {
  const run = operator(t);
  const check = { id: "boundary", kind: "behavioral", original: "fail", human: "pass" };
  const revision = "a".repeat(40);
  const sample = readInput(fixture);
  const input = (empty: string | null, candidate: string | null) => ({
    ...sample,
    suite: "crab",
    cases: [
      { id: "empty", revision, review: [], checks: [{ ...check, candidate: empty }] },
      { id: "fix", revision, review: ["private-marker"], checks: [{ ...check, candidate }] },
    ],
  });
  run(input("pass", null), /cases\.0\.checks\.candidate.*null for an empty review.*retry/);
  const incomplete = run(input(null, null), 2);
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.score, null);
  assert.equal(incomplete.eligible, 2);
  assert.deepEqual(incomplete.cases[1].errorChecks, ["boundary"]);
  assert.match(incomplete.next, /errorChecks.*retry.*No score or approval/);
  const corrected = input(null, "pass");
  const report = run(corrected, 0);
  assert.equal(report.series, incomplete.series);
  assert.equal(report.complete, true);
  assert.equal(report.cases[0].score, 0);
  assert.deepEqual([report.passed, report.eligible, report.score], [1, 2, 0.5]);
  assert.deepEqual(run(corrected, 0), report);
});
