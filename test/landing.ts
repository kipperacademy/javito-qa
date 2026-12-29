import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { LandingGit } from "../src/index/git.ts";

// Only synthetic objects in a disposable repository; no developer Git settings.
export function landing(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "sentinela-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  function put(path: string, source: string | null) {
    const dest = join(root, path);
    mkdirSync(dirname(dest), { recursive: true });
    if (source === null) rmSync(dest);
    else writeFileSync(dest, source);
  }
  function commit(files: Record<string, string | null>) {
    for (const [path, source] of Object.entries(files)) put(path, source);
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  }
  return { root, git, put, commit, repo: new LandingGit(root) };
}
