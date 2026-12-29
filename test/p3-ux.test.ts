import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("flows CLI identifies malformed fields before setup and keeps stdout empty", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "sentinela-flows-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const sha = "a".repeat(40);
  for (const [args, expected] of [
    [[], /^Invalid TARGET_SHA/],
    [["private-marker", sha], /^Invalid TARGET_SHA/],
    [["origin/main"], /^Invalid HEAD_SHA/],
    [[sha, sha.toUpperCase()], /^Invalid HEAD_SHA/],
    [[sha, sha, "--extra"], /^Usage:/],
  ] as const) {
    const result = spawnSync(process.execPath, [cli, "flows", ...args], {
      cwd,
      encoding: "utf8",
      env: {},
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expected);
    assert.match(
      result.stderr,
      /npm run flows -- origin\/main\|TARGET_SHA HEAD_SHA.*40-character lowercase/,
    );
    assert.doesNotMatch(result.stderr, /private-marker|\.env|\n\s+at /);
  }
});
