import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SetupError } from "../src/config.ts";
import { LandingGit } from "../src/index/git.ts";
import { landing } from "./landing.ts";

test("resolveCommit pins exact local refs and ignores staged and dirty edits", (t) => {
  const { repo, git, commit, put } = landing(t);
  const path = "src/example.ts";
  const base = commit({ [path]: "base" });
  git("update-ref", "refs/remotes/origin/main", base);
  git("tag", "feature/fix-1.2", base);
  const head = commit({ [path]: "approved" });
  git("branch", "feature/fix-1.2", head);
  git("branch", "origin/main", head);
  put(path, "staged");
  git("add", path);
  put(path, "unstaged");
  put("src/other.ts", "untracked");
  const before = git("status", "--porcelain");
  const target = repo.resolveCommit("origin/main");
  const pinned = repo.resolveCommit("feature/fix-1.2");
  assert.equal(target, base);
  assert.equal(pinned, head);
  assert.equal(repo.resolveCommit("HEAD"), head);
  assert.equal(repo.resolveCommit("main"), head);
  assert.equal(repo.mergeBase(target, pinned), base);
  assert.equal(git("symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git("status", "--porcelain"), before);
  git("update-ref", "refs/heads/feature/fix-1.2", base);
  git("update-ref", "refs/remotes/origin/main", head);
  assert.equal(repo.resolveCommit("feature/fix-1.2"), base);
  assert.equal(repo.resolveCommit("origin/main"), head);
  assert.equal(repo.resolveCommit(target), base);
  assert.equal(repo.resolveCommit(pinned), head);
  const files = repo.manifest(pinned);
  assert.deepEqual([...files.keys()], [path]);
  assert.deepEqual([...repo.blobs([...files.values()]).values()], ["approved"]);
});

test("resolveCommit rejects missing, ambiguous and non-commit inputs without revision expansion", (t) => {
  const { repo, git, commit, root } = landing(t);
  assert.throws(() => repo.resolveCommit("HEAD"), /Cannot resolve HEAD/);
  const sha = commit({ "src/example.ts": "committed" });
  git("tag", "-a", "release", "-m", "annotated", sha);
  git("tag", "tag-only", sha);
  git("branch", "origin/main", sha);
  git("branch", sha.slice(0, 10), sha);
  assert.throws(() => repo.resolveCommit("origin/main"), /Cannot resolve origin\/main/);
  assert.throws(() => repo.resolveCommit("missing"), /Cannot resolve missing/);
  assert.throws(() => new LandingGit(join(root, "src")).resolveCommit("HEAD"), SetupError);
  for (const ref of [
    "",
    "--all",
    "@",
    "@{-1}",
    "HEAD~1",
    "HEAD^",
    "HEAD^{commit}",
    "main@{0}",
    "HEAD:src/example.ts",
    "main..HEAD",
    "main\nHEAD",
    "main\0",
    "main;echo",
    "main.lock",
    "../main",
    "feature//main",
    "refs/heads/main",
    "refs/tags/tag-only",
    "tag-only",
    "release",
    "origin/feature",
    sha.slice(0, 10),
    "A".repeat(40),
    "0".repeat(40),
    git("rev-parse", "release"),
    git("rev-parse", `${sha}^{tree}`),
    git("rev-parse", `${sha}:src/example.ts`),
  ])
    assert.throws(() => repo.resolveCommit(ref), SetupError, ref);
  for (const ref of ["HEAD", "main"]) assert.throws(() => repo.pin(ref), SetupError);
});

test("resolveCommit uses the home checkout, not the caller's Git directory or global config", (t) => {
  const caller = landing(t);
  const checkout = landing(t);
  caller.commit({ "src/example.ts": "wrong checkout" });
  const head = checkout.commit({ "src/example.ts": "expected checkout" });
  symlinkSync(checkout.root, join(caller.root, "kipperacademy-landing"), "dir");
  caller.put(".gitconfig", "[malformed");
  const module = new URL("../src/index/git.ts", import.meta.url);
  const script = `
    import { homedir } from "node:os";
    import { LandingGit } from ${JSON.stringify(module.href)};
    if (homedir() !== process.env.HOME) throw new Error("Expected synthetic home");
    console.log(new LandingGit().resolveCommit("HEAD"));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: caller.root,
    env: {
      PATH: process.env.PATH,
      HOME: caller.root,
      GIT_DIR: join(caller.root, ".git"),
      GIT_CONFIG_GLOBAL: join(caller.root, ".gitconfig"),
    },
    encoding: "utf8",
  });
  assert.equal(output.trim(), head);
});

test("mergeBase explains unrelated local histories", (t) => {
  const { repo, git, commit } = landing(t);
  const base = commit({ "src/example.ts": "base" });
  const other = git("commit-tree", git("rev-parse", `${base}^{tree}`), "-m", "unrelated");
  assert.throws(() => repo.mergeBase(base, other), /common Git merge base/);
});
