import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { landing } from "./landing.ts";

test("flows CLI reports the merge base but gives the pinned target and head for an index retry", (t) => {
  const { root, commit, git } = landing(t);
  const base = commit({ "src/base.ts": "export const base = 1;" });
  const target = commit({ "src/target.ts": "export const target = 1;" });
  git("update-ref", "refs/remotes/origin/main", target);
  const head = git("commit-tree", "HEAD^{tree}", "-p", base, "-m", "separate head");
  const home = mkdtempSync(join(tmpdir(), "sentinela-flows-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  symlinkSync(root, join(home, "kipperacademy-landing"), "dir");

  const result = spawnSync(process.execPath, ["src/cli.ts", "flows", "origin/main", head], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(`Planning flows for ${base} → ${head}`));
  assert.ok(result.stderr.includes(`Revision ${base} not indexed`));
  assert.ok(result.stderr.includes(`npm run index -- ${target} ${head} and retry`));
});
