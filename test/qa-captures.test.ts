import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { evidence } from "../src/qa/evidence.ts";
import { browser } from "../src/review/browser.ts";
import { success } from "./qa-provider.ts";
import { sample } from "./review-sample.ts";

const captures = success.steps.with(1, "price");
const stopped = {
  ...success,
  status: "fail",
  steps: success.steps.slice(0, -1),
  stoppedAt: "revoked",
  invariant: "interaction",
  interaction: "revoke-consent",
  captures: captures.slice(0, -1),
  failureCapture: "failure",
  activations: success.activations.slice(0, -1),
  network: { ...success.network, checkout: 5 },
};

test("evidence requires ordered step captures or the legacy home and price pair", () => {
  const parse = (value: unknown) => evidence(JSON.stringify(value));
  for (const report of [{ ...success, captures }, stopped]) {
    assert.deepEqual(parse(report), report);
    const legacy = { ...report, captures: success.captures };
    assert.deepEqual(parse(legacy), legacy);
    for (const invalid of [
      report.captures.slice(0, -1),
      report.captures.with(1, "pricing"),
      report.captures.with(2, "../undecided"),
      report.captures.with(3, "undecided"),
      report.captures.with(-1, "failure"),
    ])
      assert.throws(() => parse({ ...report, captures: invalid }));
  }
  assert.throws(() => parse({ ...stopped, captures }));
});

test("browser binds expanded images to device and step without exposing filenames", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sentinela-captures-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "report.json");
  const pins = { pr: 42, target: "a".repeat(40), base: "b".repeat(40), head: "c".repeat(40) };
  const report = sample(pins);
  const [desktop, mobile] = report.headRun.results;
  assert.ok(desktop && mobile);
  function check(row: typeof success | typeof stopped, images: string[]) {
    const results = [{ ...desktop, ...row, images }, mobile];
    const headRun = { ...report.headRun, status: row.status, results };
    writeFileSync(file, JSON.stringify({ ...report, status: row.status, headRun }));
    return browser(file, pins);
  }
  for (const row of [{ ...success, captures }, stopped]) {
    const names = "failureCapture" in row ? [...row.captures, row.failureCapture] : row.captures;
    const images = names.map((name) => `desktop-${name}.png`);
    const summary = check(row, images);
    assert.equal(summary.head?.status, row.status);
    assert.doesNotMatch(JSON.stringify(summary), /\.png|images|captures|failureCapture/);
    for (const invalid of [
      images.with(2, "mobile-undecided.png"),
      images.with(2, "desktop-refused.png"),
      images.with(-1, "../desktop-failure.png"),
      images.slice(0, -1),
    ])
      assert.throws(() => check(row, invalid), /headRun.results/);
  }
});
