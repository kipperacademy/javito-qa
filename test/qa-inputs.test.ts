import assert from "node:assert/strict";
import crypto from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { SetupError } from "../src/config.ts";
import { sameDependencies } from "../src/qa/dependencies.ts";
import { inputs } from "../src/qa/inputs.ts";
import { landing } from "./landing.ts";

const workspaceManifest = "scripts/domutils-compat/package.json";
const root = {
  name: "kipperacademy-landing",
  version: "0.1.0",
  dependencies: { fixture: "^1.0.0" },
};
const tarball = {
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz",
  integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
};
const lock = {
  name: root.name,
  version: root.version,
  lockfileVersion: 3,
  packages: { "": root, "node_modules/fixture": tarball },
};
const dependencies = {
  "package.json": JSON.stringify({ ...root, private: true }),
  "package-lock.json": JSON.stringify(lock),
};
const lockDigest = crypto.hash("sha256", dependencies["package-lock.json"]);
const child = { name: "domutils", version: "4.1.2-compat.0" };
const parent = { ...root, workspaces: ["scripts/domutils-compat"] };
const workspaceDependencies = {
  "package.json": JSON.stringify({ ...parent, private: true }),
  "package-lock.json": JSON.stringify({
    ...lock,
    packages: {
      ...lock.packages,
      "": parent,
      "scripts/domutils-compat": child,
      "node_modules/domutils": { link: true, resolved: "scripts/domutils-compat" },
    },
  }),
  [workspaceManifest]: JSON.stringify({ ...child, private: true }),
};
const workspaceLock = crypto.hash("sha256", workspaceDependencies["package-lock.json"]);
const workspaceScript = "scripts/domutils-compat/index.js";
const installed = "public/assets/materials/setup/codex-instalado.webp";
const login = "public/assets/materials/setup/codex-login.webp";
const buildPins = {
  [workspaceScript]: "8a500d3faeca2f9028b328c2a87a50b05e5e15ffb2a0ba2241182f1c0f01a14a",
  "scripts/build/live-covers.ts":
    "d08d0240e5abcf21ac5aaa782fb3bcfd7cda6615a9a9546393a1eec6029a4163",
  "scripts/ci/audit-dictionary.ts":
    "480d9e5a5a9f32356c1a87edc8531549178d731c716672fda630cdb0adb0e9fe",
  "src/modules/company-leads/ConsultationButton.astro":
    "26dc7275f3ff1b9d680d9bfa1d6c16615575fd5c9943b8a22448aa458ed396eb",
  "src/modules/company-leads/Experience.astro":
    "3889287ea4b87c0ef9f9381afc386276d017a2d4489e0e965489e45e28da1b88",
  "src/modules/company-leads/PoraCase.astro":
    "b1663c63f9964d069af83b209367a43c5e6b9db8ed801c9b341c2840ae050d2e",
  [installed]: "9f0cc49e89e872a553977e5410c1a29df463a3525d7535d39dac0e7a0feeec52",
  [login]: "b2c5e64520dc130c047334c355f07255ae3b327c4203c7476eecca04e4389122",
};
const acquisitionPins = {
  "tests/analytics/acquisition-report.test.ts":
    "9a017dee87d415c4897123fc390f02dd9a905cafea3f6a8e657217434324fc69",
  "scripts/landing-acquisition.ts":
    "6e9930cfb91fc5c4bf8d02d5ff01ae7cee8e47a03187e2e3129533236630cd2d",
  "infra/posthog/landing_acquisition.sql":
    "771973c04319fb9da5a0b71b11be10a3b1a4d56d2ef7c519e9f4ae141b916265",
  "infra/posthog/landing_traffic_quality.sql":
    "1831c145777030bbf9d26908825486a9d621fc649c82251a054eccaac31bb738",
};
function offline(path: string) {
  return path.endsWith(".webp") ? `RIFF----WEBP${path}` : `offline ${path}`;
}
const inventoryPath = "docs/design/dicionario-de-ia.md";
const inventory = Array.from({ length: 8 }, (_, group) => {
  const count = group === 0 ? 10 : 13;
  const rows = Array.from(
    { length: count },
    (_, i) => `| Termo ${group}-${i} | Term ${group}-${i} | What? |`,
  );
  return [`### Group ${group} · ${count}`, ...rows].join("\n");
}).join("\n");
const dictionary = {
  "content/dictionary/entries/agent/agent.json": "synthetic dictionary entry",
  "content/dictionary/source-index.json": "synthetic dictionary index",
  [inventoryPath]: `# Notes\nhttps://app.paper.design/fixture\n${inventory}\neditorial notes`,
};

// Exercise the success path without vendoring landing files or requiring its clone.
function approveFixture(t: TestContext, document = dictionary[inventoryPath]) {
  const hash = crypto.hash;
  const entries = Object.entries({ ...dictionary, [inventoryPath]: document });
  const digests = new Map([
    [
      JSON.stringify(Object.keys(dictionary)),
      "b12e2b63d5a51a0dcb19cdc91295b761f77ac577b17a25db9a1636aaf60c39e3",
    ],
    [
      JSON.stringify(entries.map(([path, text]) => [path, hash("sha256", text)])),
      "4bb690cf6ca70744049bce95a35482e1d72933225b41f627d35e4478e9c77c43",
    ],
  ]);
  for (const [path, digest] of Object.entries({ ...buildPins, ...acquisitionPins }))
    digests.set(offline(path), digest);
  t.mock.method(crypto, "hash", (algorithm: string, data: Buffer | string) => {
    assert.equal(algorithm, "sha256");
    return digests.get(data.toString()) ?? hash(algorithm, data);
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

test("inputs validates committed npm JSON and still requires essential build inputs", (t) => {
  const { repo, commit } = landing(t);
  const sha = commit(dependencies);
  assert.throws(() => inputs(repo, "origin/main"), /full lowercase Git object ID/);
  assert.throws(() => inputs(repo, sha), /Missing required landing QA input/);
  const changed = commit({ "package-lock.json": "synthetic lock\n" });
  assert.throws(() => inputs(repo, changed), /Invalid package-lock\.json/);
  const missing = commit({ "package.json": null });
  assert.throws(() => inputs(repo, missing), /Missing package\.json/);
});

test("accept older projects, formatting and new registry versions; replay requires the same manifests", (t) => {
  const { repo, commit } = landing(t);
  commit(fixture);
  const base = inputs(
    repo,
    commit({
      "content/skills.json": null,
      "scripts/build/published-snapshot.ts": null,
      "scripts/build/current-release.ts": null,
      "scripts/build/uploaded-images.ts": null,
    }),
  );
  const next = inputs(
    repo,
    commit({
      "package.json": JSON.stringify(
        { ...root, private: true, scripts: { build: "other" } },
        null,
        2,
      ),
    }),
  );
  assert.equal(base.lockDigest, next.lockDigest);
  assert.ok(!sameDependencies(base, next));
  const updated = JSON.stringify(
    {
      ...lock,
      packages: {
        "": root,
        "node_modules/fixture": {
          ...tarball,
          version: "1.2.0",
          resolved: tarball.resolved.replace("1.0.0", "1.2.0"),
        },
      },
    },
    null,
    2,
  );
  const head = inputs(repo, commit({ "package-lock.json": updated }));
  assert.equal(head.lockDigest, crypto.hash("sha256", updated));
  assert.ok(!sameDependencies(head, next));
  assert.ok(sameDependencies(head, inputs(repo, commit({ "src/index.ts": "other" }))));
  const skills = commit({ "src/modules/skills/catalog.ts": "catalog" });
  assert.throws(() => inputs(repo, skills), /content\/skills\.json/);
  const release = commit({
    "src/modules/skills/catalog.ts": null,
    "scripts/build/prepare.ts": "import './current-release';",
  });
  assert.throws(() => inputs(repo, release), /current-release/);
});

test("support scoped npm aliases and verify the actual tarball name", (t) => {
  const { repo, commit } = landing(t);
  const alias = { ...root, dependencies: { fixture: "npm:@scope/real@^1.0.0" } };
  const entry = {
    ...tarball,
    name: "@scope/real",
    resolved: "https://registry.npmjs.org/@scope/real/-/real-1.0.0.tgz",
  };
  const locked = (resolved: string) =>
    JSON.stringify({
      ...lock,
      packages: { "": alias, "node_modules/fixture": { ...entry, resolved } },
    });
  const sha = commit({
    ...fixture,
    "package.json": JSON.stringify({ ...alias, private: true }),
    "package-lock.json": locked(entry.resolved),
  });
  assert.equal(inputs(repo, sha).dependencies.length, 2);
  const changed = commit({ "package-lock.json": locked(tarball.resolved) });
  assert.throws(() => inputs(repo, changed), /canonical HTTPS/);
});

test("reject unsafe npm sources, integrity, paths and stale declarations before transfer", (t) => {
  const { repo, commit } = landing(t);
  commit(fixture);
  function reject(pkg: unknown, locked: unknown) {
    const sha = commit({
      "package.json": JSON.stringify(pkg),
      "package-lock.json": JSON.stringify(locked),
    });
    assert.throws(
      () => inputs(repo, sha),
      (e) => e instanceof SetupError && !e.message.includes("marker"),
    );
  }
  const pkg = { ...root, private: true };
  for (const patch of [
    { resolved: "https://registry.npmjs.org.marker.invalid/fixture/-/fixture-1.0.0.tgz" },
    { resolved: `${tarball.resolved}?marker` },
    { resolved: "file:../marker" },
    { resolved: "git+https://example.org/marker" },
    { integrity: undefined },
    { integrity: "sha512-marker==" },
    { link: true },
    { _resolved: "file:marker" },
    { bin: { cli: "../marker" } },
    { dependencies: { child: "github:marker/repo" } },
    { optionalDependencies: { foo: "file:marker" } },
    { version: "2.0.0", resolved: tarball.resolved.replace("1.0.0", "2.0.0") },
  ])
    reject(pkg, {
      ...lock,
      packages: { "": root, "node_modules/fixture": { ...tarball, ...patch } },
    });
  for (const spec of [
    "file:marker",
    "https://registry.npmjs.org/marker",
    "npm:foo@file:marker",
    "git+ssh://marker",
    "marker/repo",
    "latest",
  ]) {
    const manifest = { ...root, dependencies: { fixture: spec } };
    reject(
      { ...manifest, private: true },
      { ...lock, packages: { ...lock.packages, "": manifest } },
    );
  }
  reject(pkg, { ...lock, lockfileVersion: 2 });
  reject(pkg, { ...lock, packages: { ...lock.packages, "node_modules/../marker": tarball } });
  reject({ ...pkg, overrides: { fixture: { child: "file:marker" } } }, lock);
  reject({ ...pkg, dependencies: { fixture: "^2.0.0" } }, lock);
  reject({ ...pkg, workspaces: ["scripts/*"] }, lock);
  reject({ ...pkg, packageManager: "pnpm@marker" }, lock);
  reject({ ...pkg, scripts: { build: "Bearer marker12345678" } }, lock);
});

function unsupported(error: unknown) {
  return (
    error instanceof SetupError &&
    /unsupported/.test(error.message) &&
    !error.message.includes("marker")
  );
}

const workspaceFixture = {
  ...fixture,
  ...workspaceDependencies,
  ...dictionary,
  ...Object.fromEntries(Object.keys(buildPins).map((path) => [path, offline(path)])),
};
const acquisition = Object.fromEntries(
  Object.keys(acquisitionPins).map((path) => [path, offline(path)]),
);

test("inputs allows only validated manifests and lock during workspace installation", (t) => {
  approveFixture(t);
  const { repo, commit } = landing(t);
  const base = commit({
    ...workspaceFixture,
    "infra/posthog/other.sql": "unused",
    "docs/design/other.md": "unused",
    "content/dictionary/README.md": "unused",
    "scripts/ci/other.ts": "unused",
    ".npmrc": "unused",
  });
  const head = commit(acquisition);
  for (const sha of [base, head]) {
    const bundle = inputs(repo, sha);
    assert.equal(bundle.lockDigest, workspaceLock);
    assert.deepEqual(
      bundle.dependencies,
      Object.entries(workspaceDependencies).map(([path, text]) => ({
        path,
        content: Buffer.from(text),
      })),
    );
    const expected = {
      ...workspaceFixture,
      ...(sha === head ? acquisition : {}),
      [inventoryPath]: `${inventory}\n`,
    };
    assert.deepEqual(
      Object.fromEntries(bundle.files.map(({ path, content }) => [path, content.toString()])),
      Object.fromEntries(
        Object.entries(expected).filter(([path]) => !Object.hasOwn(workspaceDependencies, path)),
      ),
    );
  }
});

test("inputs rejects mixed dependency sets, incomplete or changed offline pins and dictionary drift", (t) => {
  approveFixture(t);
  const { repo, commit } = landing(t);
  const head: Record<string, string> = { ...workspaceFixture, ...acquisition };
  commit(head);
  const changes: Record<string, string | null>[] = [
    { "package.json": dependencies["package.json"] },
    { "package-lock.json": dependencies["package-lock.json"] },
    dependencies,
    { [workspaceManifest]: null },
    { [workspaceManifest]: "changed" },
    { [workspaceScript]: null },
    { [workspaceScript]: "changed" },
    { [login]: offline(installed), [installed]: offline(login) },
    { [installed]: `${offline(installed)}marker` },
    { "src/modules/company-leads/PoraCase.astro": "changed" },
    { "scripts/build/live-covers.ts": null },
    { "infra/posthog/landing_acquisition.sql": "changed" },
    { "infra/posthog/landing_traffic_quality.sql": null },
    { "content/dictionary/entries/agent/agent.json": "changed" },
    { [inventoryPath]: `${dictionary[inventoryPath]}\nextra notes` },
  ];
  let restore: Record<string, string | null> = {};
  for (const change of changes) {
    const sha = commit({ ...restore, ...change });
    const group =
      workspaceScript in change
        ? "build"
        : "infra/posthog/landing_acquisition.sql" in change
          ? "acquisition"
          : null;
    assert.throws(
      () => inputs(repo, sha),
      (error: unknown) =>
        error instanceof SetupError &&
        (!group ||
          (error.message.includes(`${group} inputs`) &&
            error.message.includes("review the offline pins"))),
      Object.keys(change).join(", "),
    );
    restore = Object.fromEntries(Object.keys(change).map((path) => [path, head[path] ?? null]));
  }
});

for (const [name, document] of [
  ["credential in discarded notes", `${inventory}\nconst password = 'marker'`],
  ["missing row", inventory.slice(0, inventory.lastIndexOf("\n"))],
  ["missing heading", inventory.replace("### Group 1 · 13", "")],
  ["link in a retained row", inventory.replace("What?", "https://example.invalid/?")],
] as const) {
  test(`inputs checks the original inventory even with a matching digest: ${name}`, (t) => {
    approveFixture(t, document);
    const { repo, commit } = landing(t);
    const sha = commit({ ...workspaceFixture, [inventoryPath]: document });
    assert.throws(() => inputs(repo, sha), unsupported);
  });
}

test("reject excess dictionary paths before sorting or reading blobs", (t) => {
  const { repo } = landing(t);
  let count = 0;
  t.mock.method(repo, "tree", function* () {
    while (count < 100_000)
      yield { path: `content/dictionary/entries/${++count}.json`, regular: true, id: "0" };
  });
  const read = t.mock.method(repo, "binaryBlobs");
  assert.throws(() => inputs(repo, "a".repeat(40)), /dictionary.*review the offline pins/);
  assert.equal(count, 104);
  assert.equal(read.mock.callCount(), 0);
});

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
    ["120000", blob, workspaceManifest],
    ["120000", blob, workspaceScript],
    ["120000", blob, login],
    ["100644", blob, "scripts/domutils-compat/extra.js"],
    ["100644", blob, "public/assets/materials/setup/codex-other.webp"],
    ["100644", blob, "src/modules/company-leads/Other.astro"],
    ["100644", blob, "tests/analytics/other-report.test.ts"],
    ["100644", blob, "content/dictionary/entries/agent/extra.json"],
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
