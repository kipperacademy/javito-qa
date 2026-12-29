import assert from "node:assert/strict";
import crypto from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { SetupError } from "../src/config.ts";
import { inputs } from "../src/qa/inputs.ts";
import { landing } from "./landing.ts";

const lockDigest = "db9f7187ce48c698a6bf306f55abeccd545f3d64194ecced0d5d042cdeea0e9f";
const dependencies = { "package.json": "synthetic package", "package-lock.json": "synthetic lock" };

// Exercise the success path without vendoring landing files or requiring its clone.
function approveFixture(t: TestContext) {
  const hash = crypto.hash;
  t.mock.method(crypto, "hash", (algorithm: string, data: Buffer) => {
    assert.equal(algorithm, "sha256");
    if (data.toString() === dependencies["package.json"])
      return "96569342519d9d7f62ae364078e0ec25a1d7ec704d1db5466e93cc62277a46fa";
    if (data.toString() === dependencies["package-lock.json"]) return lockDigest;
    return hash(algorithm, data);
  });
}

const files = [
  "astro.config.mjs",
  "playwright.config.ts",
  "tsconfig.json",
  "vitest.config.ts",
  "content/assets.json",
  "content/published.json",
  "content/skills.json",
  "content/source/video-credits.json",
  "scripts/env.mjs",
  "scripts/serve.mjs",
  "scripts/build/bundle-inventory.mjs",
  "scripts/build/current-release.ts",
  "scripts/build/finalize.ts",
  "scripts/build/prepare.ts",
  "scripts/build/published-snapshot.ts",
  "scripts/build/uploaded-images.ts",
  "scripts/ci/audit-artifact.ts",
  "scripts/ci/bundle-budget.ts",
  "scripts/ci/evidence-redaction.mjs",
  "scripts/ci/playwright-setup.ts",
  "scripts/ci/preview-auth.mjs",
  "scripts/ci/sandboxed-chromium.mjs",
  "scripts/import/render-mermaid.mjs",
  "src/pages/index.astro",
  "src/modules/analytics/sdk-integrity.json",
  "src/modules/publishing/affected.ts",
  "src/modules/publishing/budgets.ts",
  "src/modules/publishing/build.ts",
  "src/modules/publishing/bundle-graph.ts",
  "tests/analytics/e2e/consent.spec.ts",
  "tests/landing/e2e/landing.spec.ts",
  "tests/analytics/consent.test.ts",
  "tests/landing/club-offer.test.ts",
  "src/pages/[slug].astro",
  "src/modules/progress/credential.ts",
  "src/env.d.ts",
  "public/fonts/geist-mono-LICENSE",
  "public/assets/courses/llms-agentes/tokens.svg",
];
const fixture = {
  ...dependencies,
  ...Object.fromEntries(files.map((path) => [path, `fixture ${path}`])),
};

test("inputs separates approved dependencies and preserves pinned fixture and binary bytes", (t) => {
  approveFixture(t);
  const { repo, root, commit, put } = landing(t);
  const icon = Buffer.from([0, 0, 1, 0, 255, 10, 13]);
  put("public/favicon.ico", "");
  writeFileSync(join(root, "public/favicon.ico"), icon);
  const sha = commit({
    ...fixture,
    "content/publication.json": "optional release",
    "content/import-report.json": "unused",
    "scripts/ci/stage.ts": "unused",
    "tests/analytics/cross-host/checkout.spec.ts": "unused",
    "tests/performance/probe.test.ts": "unused",
    "infra/probes/lib/measure.mjs": "unused",
    "docs/checkout-handoff.md": "unused",
    ".agents/guide.md": "unused",
    ".npmrc": "unused",
    "AGENTS.md": "unused",
    "node_modules/extra/index.js": "unused",
  });
  put("src/pages/index.astro", "uncommitted");
  const bundle = inputs(repo, sha);
  assert.deepEqual(
    bundle.dependencies,
    Object.entries(dependencies).map(([path, text]) => ({ path, content: Buffer.from(text) })),
  );
  assert.equal(bundle.lockDigest, lockDigest);
  const actual = new Map(bundle.files.map(({ path, content }) => [path, content]));
  assert.deepEqual(
    [...actual.keys()].sort(),
    [...files, "public/favicon.ico", "content/publication.json"].sort(),
  );
  assert.deepEqual(actual.get("public/favicon.ico"), icon);
  for (const path of files) assert.equal(actual.get(path)?.toString(), `fixture ${path}`);
});

test("inputs requires both exact SHA-256 pins, required build inputs and an immutable commit", (t) => {
  const { repo, commit } = landing(t);
  const sha = commit(dependencies);
  assert.throws(() => inputs(repo, "origin/main"), /full lowercase Git object ID/);
  assert.throws(() => inputs(repo, sha), /package\.json.*maintainer.*review/);
  approveFixture(t);
  assert.throws(() => inputs(repo, sha), /Missing required landing QA input/);
  const changed = commit({ "package-lock.json": "synthetic lock\n" });
  assert.throws(() => inputs(repo, changed), /package-lock\.json.*maintainer.*review/);
  const missing = commit({ "package.json": null });
  assert.throws(() => inputs(repo, missing), /package\.json.*maintainer.*review/);
});

function unsupported(error: unknown) {
  return (
    error instanceof SetupError &&
    /unsupported/.test(error.message) &&
    !error.message.includes("marker")
  );
}

test("inputs rejects symlinks, gitlinks and unsafe names before reading any payload", (t) => {
  const { repo, commit, git } = landing(t);
  const sha = commit({ "src/regular.ts": "fixture" });
  const blob = git("rev-parse", `${sha}:src/regular.ts`);
  const read = t.mock.method(repo, "binaryBlobs");
  for (const [mode, id, path] of [
    ["120000", blob, "public/marker.jpg"],
    ["160000", sha, "src/marker"],
    ["120000", blob, "scripts/build/prepare.ts"],
    ["120000", blob, "package.json"],
    ["100644", blob, "src/marker\n.ts"],
    ["100644", blob, "src/.marker/main.ts"],
    ["100644", blob, "src/marker\\x.ts"],
    ["100644", blob, "src/marker.pem"],
    ["100644", blob, "src/marker/secret.ts"],
    ["100644", blob, "public/marker/private.png"],
    ["100644", blob, "tests/analytics/marker/agent.ts"],
  ] as const) {
    git("read-tree", sha);
    git("update-index", "--add", "--cacheinfo", `${mode},${id},${path}`);
    const pinned = git("commit-tree", git("write-tree"), "-m", "fixture");
    assert.throws(() => inputs(repo, pinned), unsupported, path);
  }
  assert.equal(read.mock.callCount(), 0);
});

test("inputs refuses LFS pointers, key markers, invalid text and disguised assets without leaks", (t) => {
  approveFixture(t);
  const { repo, commit } = landing(t);
  commit(fixture);
  for (const source of [
    "version https://git-lfs.github.com/spec/v1\nmarker",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nmarker",
    "const x = 'ghp_marker12345678'",
    "const password = 'marker'",
    "const VERCEL_TOKEN = 'marker'",
    "const token = 'vcp_marker12345678'",
    "Authorization: Basic U1lOVEhFVElDOk1BUktFUg==",
    "a\0marker",
  ]) {
    const sha = commit({ "src/example.ts": source });
    assert.throws(() => inputs(repo, sha), unsupported);
  }
  const sha = commit({ "src/example.ts": null, "public/test.png": "marker" });
  assert.throws(() => inputs(repo, sha), unsupported);
});

test("binaryBlobs bounds the materialized size including aliases, not just distinct bytes", (t) => {
  const { repo, commit, git } = landing(t);
  const sha = commit({ "src/large.ts": "x".repeat(1024 * 1024 + 1) });
  const id = git("rev-parse", `${sha}:src/large.ts`);
  assert.equal(repo.blobs([id]).size, 0);
  assert.equal(repo.binaryBlobs([id, id]).get(id)?.length, 1024 * 1024 + 1);
  assert.throws(() => repo.binaryBlobs(Array(32).fill(id)), /32 MiB/);
  assert.throws(() => repo.binaryBlobs(Array(5001).fill(id)), /5,000/);
  assert.throws(() => repo.binaryBlobs([sha]), SetupError);
});
