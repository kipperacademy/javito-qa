import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseLocal } from "../src/review/local.ts";

test("paid flags cannot implicitly authorize another provider", () => {
  for (const flags of [
    ["--allow-sandbox"],
    ["--live", "--allow-sandbox"],
    ["--mode", "browser", "--live"],
    ["--mode", "browser", "--allow-sandbox", "--live", "--qa", "fixture.json"],
    ["--mode", "context", "--qa", "fixture.json"],
    ["--rerun"],
    ["--live", "--live"],
    ["--mode", "other"],
    ["--pr", "42"],
    ["--staged"],
    ["--head", "--live"],
    ["show", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "--live"],
  ])
    assert.throws(() => parseLocal(["review", ...flags]));
  const a = parseLocal(
    ["review", "--mode", "browser", "--qa", "qa/report.json", "--live"],
    "/tmp/operator",
  );
  assert.ok("file" in a);
  assert.equal(a.file, "/tmp/operator/qa/report.json");
  assert.equal(a.allow, false);
  assert.equal(a.base, "origin/main");
  assert.equal(a.head, "HEAD");
});

test("entry point from an unrelated directory returns safe JSON errors before configuration", () => {
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "../scripts/sentinela.mjs"),
      "review",
      "--mode",
      "browser",
      "--live",
      "--format",
      "json",
    ],
    { cwd: tmpdir(), env: { PATH: process.env.PATH }, encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).next, /exactly one.*--allow-sandbox.*--qa FILE/);
});
