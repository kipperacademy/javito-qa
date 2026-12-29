import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepare } from "../src/index/commands.ts";

const sha = "a".repeat(40);
const head = "b".repeat(40);

test("prepare accepts the documented index forms and identifies the invalid revision", () => {
  for (const args of [[], ["origin/main"], [sha], ["origin/main", head], [sha, head]]) {
    assert.equal(typeof prepare("index", args), "function");
  }
  for (const base of ["main", sha.slice(0, 7), sha.toUpperCase(), "--unknown"]) {
    assert.throws(() => prepare("index", [base]), /BASE_SHA.*40-character lowercase/);
  }
  assert.throws(() => prepare("index", [sha, "origin/main"]), /HEAD_SHA.*40-character lowercase/);
  assert.throws(() => prepare("index", [sha, head, sha]), /Usage: npm run index/);
});

test("prepare explains the search SHA and enforces UTF-8 query limits", () => {
  assert.throws(() => prepare("search", ["origin/main", "query"]), /40 lowercase.*npm run index/);
  assert.throws(() => prepare("search", [sha]), /Usage: npm run search/);
  const limit = "é".repeat(512);
  assert.equal(typeof prepare("search", [sha, limit]), "function");
  for (const query of ["  ", " --unknown", "a\0b", `${limit}x`]) {
    assert.throws(
      () => prepare("search", [sha, query]),
      /search query.*1024 UTF-8 bytes.*sharedPreference/,
    );
  }
});

test("CLI reports usage before loading configuration and keeps invalid input off both streams", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "sentinela-usage-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  for (const [args, guidance] of [
    [["index", sha, "fixture-private", "--embed"], /Invalid HEAD_SHA.*npm run index/],
    [
      ["search", sha, "fixture-private", "words", "--embed"],
      /npm run search.*"path, symbol or words"/,
    ],
  ] as const) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: {} });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, guidance);
    assert.doesNotMatch(result.stderr, /fixture-private|\.env|\n\s+at /);
  }
});
