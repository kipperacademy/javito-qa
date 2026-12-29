import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { indexPair } from "../src/index/commands.ts";
import { parseFile } from "../src/index/parse.ts";
import { sanitize } from "../src/index/privacy.ts";
import { buildRevision, overlay } from "../src/index/revision.ts";
import { search } from "../src/index/search.ts";
import { fillVectors, modelVersion } from "../src/index/semantic.ts";
import { embed, MODEL } from "../src/index/vectors.ts";
import { landing } from "./landing.ts";

test("a later Markdown setting cannot turn a password into a type annotation", () => {
  assert.doesNotMatch(sanitize("password: fixture-marker, enabled=true"), /fixture-marker/);
  assert.doesNotMatch(sanitize("password: fixtureMarker enabled=true"), /fixtureMarker/);
  assert.doesNotMatch(sanitize("password: fixtureMarker=abc"), /fixtureMarker|abc/);
  assert.doesNotMatch(
    sanitize('const password: string | null = "fixture-marker"'),
    /fixture-marker/,
  );
});
test("reject excess chunks during emission rather than falling back to text", async () => {
  await assert.rejects(parseFile("docs/limit.md", "# a\n".repeat(50001)), /50,000 chunks/);
  assert.equal((await parseFile("docs/test.md", "# one\n# two", 2)).chunks.length, 2);
});

test("decoded control characters, projected entities and crowded consent matches", async (t) => {
  const { repo, commit } = landing(t);
  const sha = commit({
    "src/modules/analytics/shared-preference.ts": "export const sharedPreference=1;",
    ...Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [
        `src/modules/analytics/duplicate${i}.ts`,
        "export const sharedPreference=true;",
      ]),
    ),
    "tests/analytics/e2e/consent.spec.ts": "export const placeholder=true;",
    "tests/analytics/consent.test.ts": String.raw`export const sharedPreference=0; test("a\0b",()=>{});`,
    "content/published.json": JSON.stringify({
      courses: [{ slug: "id\0x", title: "topic", owner: "omitted-marker" }],
    }),
  });
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, sha);
    const result = await search(db, sha, "sharedPreference");
    assert.equal(result.results.length, 12);
    assert.ok(result.results.some((r) => r.symbol === "a�b"));
    assert.equal(result.missingAnchors.length, 3);
    const helper = await search(db, sha, "placeholder");
    assert.equal(helper.results[0]?.symbol, "placeholder");
    assert.ok(helper.missingAnchors.includes("tests/analytics/e2e/consent.spec.ts"));
    const entity = (await search(db, sha, "topic")).results[0];
    assert.equal(entity?.symbol, "id�x");
    assert.doesNotMatch(entity.text, /omitted-marker/);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("full text indexes script and style bodies without changing citations", async (t) => {
  const { repo, commit } = landing(t);
  const script = "<script>const publicMarker = 1;</script>";
  const style = "<style>.visibleMarker { color: red }</style>";
  const sha = commit({ "src/Test.astro": [script, style].join("\n") });
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, sha);
    for (const [term, body, line] of [
      ["publicMarker", script, 1],
      ["visibleMarker", style, 2],
    ] as const) {
      const hit = (await search(db, sha, term)).results[0];
      assert.equal(hit?.reason, "text");
      assert.equal(hit.text, body);
      assert.equal(hit.start, line);
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("explicit imports only follow compatible source replacements after deletion", async (t) => {
  const { repo, commit } = landing(t);
  const base = commit({
    "src/caller.ts":
      "import './widget.js'; import './modern.mjs'; import './legacy.cjs'; import './widget.service'; import './schema.test'; import './widget.browser'; require('./widget.config');",
    "src/widget.service.ts": "export const service = true;",
    "src/schema.test.ts": "export const schema = true;",
    "src/widget.browser.ts": "export const browser = true;",
    "src/widget.config.js": "module.exports = {};",
    "src/widget.js": "export const original = 1;",
    "src/widget.css": ".a { color: red }",
    "src/widget/index.ts": "export const directory = 1;",
    "src/modern.mts": "export const modern = 1;",
    "src/legacy.cts": "export const legacy = 1;",
  });
  const head = commit({ "src/widget.js": null });
  const replacement = commit({ "src/widget.ts": "export const updated = 2;" });
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    for (const [sha, widget] of [
      [base, "src/widget.js"],
      [head, null],
      [replacement, "src/widget.ts"],
    ] as const) {
      await buildRevision(db, repo, sha);
      const hits = (await search(db, sha, "caller.ts")).results;
      assert.deepEqual(
        new Set(hits.filter((hit) => hit.reason === "dependency").map((hit) => hit.path)),
        new Set([
          "src/modern.mts",
          "src/legacy.cts",
          "src/schema.test.ts",
          "src/widget.service.ts",
          "src/widget.browser.ts",
          "src/widget.config.js",
          ...(widget ? [widget] : []),
        ]),
      );
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("merge base, incremental manifest and caller edges respect replacement and deletion", async (t) => {
  const { repo, git, commit, put } = landing(t);
  const path = "src/modules/analytics/shared-preference.ts";
  const base = commit({
    [path]: "export const sharedPreference = true;",
    "src/caller.ts": "import './modules/analytics/shared-preference';",
    "docs/checkout-handoff.md": "# Handoff",
    "tests/analytics/consent.test.ts": "it('consent',()=>{});",
    "tests/analytics/e2e/consent.spec.ts": "test('consent in UI',()=>{});",
    "tests/analytics/cross-host/checkout.spec.ts": "test('checkout',()=>{});",
  });
  const target = commit({ "src/target.ts": "export const targetOnlyMarker = 1;" });
  git("update-ref", "refs/remotes/origin/main", target);
  git("switch", "-q", "-c", "pr", base);
  const head = commit({ [path]: null, "src/renamed.ts": "export const renamedOnlyMarker = true;" });
  put(path, "throw Error('dirty')");
  assert.equal(repo.mergeBase(repo.pin("origin/main"), repo.pin(head)), base);
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    const first = await buildRevision(db, repo, base);
    assert.equal(first.parsed, 6);
    assert.equal((await search(db, base, "caller.ts")).results[0]?.path, "src/caller.ts");
    assert.equal((await buildRevision(db, repo, base)).parsed, 0);
    const last = await buildRevision(db, repo, head);
    assert.equal(last.parsed, 1);
    assert.deepEqual(overlay(first.entries, last.entries), {
      added: ["src/renamed.ts"],
      modified: [],
      deleted: [path],
    });
    for (const term of ["sharedPreference", path, "shared-preference.ts"]) {
      const { flows, results, missingAnchors } = await search(db, base, term);
      assert.deepEqual(flows, ["F02", "F03"]);
      assert.deepEqual(missingAnchors, []);
      assert.ok(results.some((r) => r.path === "src/caller.ts" && r.reason === "dependency"));
      assert.equal(results[0]?.path, path);
      assert.ok(results.every((r) => r.sha === base && !r.text.includes("dirty")));
    }
    assert.deepEqual((await search(db, head, "sharedPreference")).results, []);
    assert.deepEqual((await search(db, base, "renamedOnlyMarker")).results, []);
    assert.equal((await search(db, head, "renamedOnlyMarker")).results[0]?.path, "src/renamed.ts");
    await assert.rejects(search(db, target, "targetOnlyMarker"), /not indexed/);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("offline provider: pgvector ranking, redaction, cache reuse and metered failed requests", async (t) => {
  const { repo, commit } = landing(t);
  const sha = commit({
    "src/orange.ts": "export const orange = 'alice@example.com';",
    "src/green.ts": 'export const password: string = "fixture-marker";',
    "src/generic.ts": 'export const genericPassword: NonNullable<string> = "fixture-marker";',
    "src/nested.ts": 'export const nestedPassword: Pick<T, "prop"> =\n "fixture-marker";',
    "src/card.astro": `---
const password: Extract<string, string> = "fixture-marker";
---
<script>
const config = {password: process.env.DB_PASSWORD ?? "fixture-marker"};
</script>
<Widget password={"fixture-marker"} apiKey = {input ?? 'fixture-marker'} {...{token: 'fixture-marker'}} />`,
    "src/options.ts": 'const config = { "password": getValue() ?? "fixture-marker" };',
    "src/default.ts": '({password = input ?? "fixture-marker"} = options);',
    "src/data/customerExport.ts": 'export const marker="fixture-marker";',
  });
  const db = await connect(loadConfig(), "app");
  const sent: string[] = [];
  let fail = false;
  let malformed = false;
  assert.equal(modelVersion, "text-embedding-3-small:1536:v1");
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://ai-gateway.vercel.sh/v1/embeddings");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer fixture");
    const { input, model } = JSON.parse(String(options.body)) as { input: string[]; model: string };
    assert.equal(model, "openai/text-embedding-3-small");
    sent.push(...input);
    if (malformed) return Response.json({ model: MODEL, data: [{ index: 0, embedding: [1] }] });
    if (fail) return new Response("provider detail", { status: 429 });
    return Response.json({
      model: "openai/text-embedding-3-small",
      providerMetadata: { gateway: { routing: {}, cost: "0.00000012" } },
      usage: { prompt_tokens: 17 },
      data: input
        .map((text, index) => {
          const embedding = new Array(1536).fill(0);
          embedding[/orange|fruit/.test(text) ? 0 : 1] = 1;
          return { index, embedding };
        })
        .reverse(),
    });
  });
  try {
    await db.query("BEGIN");
    const empty = commit({
      "src/orange.ts": null,
      "src/green.ts": null,
      "src/generic.ts": null,
      "src/nested.ts": null,
      "src/options.ts": null,
      "src/default.ts": null,
      "src/card.astro": null,
    });
    const unavailable = "0".repeat(40);
    await assert.rejects(indexPair(db, repo, unavailable), /BASE_SHA.*locally/);
    await assert.rejects(indexPair(db, repo, sha, unavailable), /HEAD_SHA.*locally/);
    await buildRevision(db, repo, empty);
    assert.match((await search(db, empty, "fruit", "fixture")).hint ?? "", /No searchable chunks/);
    assert.equal(sent.length, 0);
    await buildRevision(db, repo, sha);
    await assert.rejects(search(db, sha, "fruit", "fixture"), /Incomplete vectors/);
    assert.equal(await fillVectors(db, sha, "fixture"), 9);
    assert.equal(await fillVectors(db, sha, "fixture"), 0);
    assert.equal(sent.length, 9);
    assert.ok(sent.some((s) => s.includes("<Widget") && s.includes("[REDACTED]")));
    assert.ok(sent.some((s) => s.includes("({password") && s.includes("[REDACTED]")));
    assert.ok(sent.some((s) => s.includes("<script>") && s.includes("[REDACTED]")));
    assert.ok(sent.some((s) => s.startsWith("---") && s.includes("[REDACTED]")));
    assert.doesNotMatch(sent.join(""), /alice@example.com|fixture-marker/);
    const hit = await search(db, sha, "fruit", "fixture");
    assert.equal(hit.results[0]?.path, "src/orange.ts");
    assert.equal(hit.results[0]?.reason, "semantic");
    fail = true;
    await assert.rejects(search(db, sha, "fruit", "fixture"), /Rate limit/);
    malformed = true;
    await assert.rejects(search(db, sha, "fruit", "fixture"), /Invalid embedding response.*billed/);
    const { rows } = await db.query(
      `SELECT outcome,embedding_tokens FROM telemetry.attempts
      WHERE xmin=pg_current_xact_id()::xid AND model=$1 ORDER BY outcome`,
      ["openai/text-embedding-3-small"],
    );
    assert.deepEqual(
      rows.map((r) => [r.outcome, r.embedding_tokens]),
      [
        ["failed", null],
        ["failed", null],
        ["succeeded", "17"],
        ["succeeded", "17"],
      ],
    );
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("Gateway errors give safe recovery steps and other models cannot populate the cache", async (t) => {
  const db = await connect(loadConfig(), "app");
  let status = 200;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      {
        error: "private-marker",
        model: "openai/text-embedding-3-large",
        data: [{ index: 0, embedding: new Array(1536).fill(1) }],
      },
      { status },
    ),
  );
  try {
    await db.query("BEGIN");
    for (status of [401, 403, 402, 200]) {
      await assert.rejects(embed(db, ["query-marker"], "key-marker"), (error: Error) => {
        assert.doesNotMatch(error.message, /marker/);
        if (status === 200) assert.match(error.message, /Invalid embedding response/);
        else if (status === 402) assert.match(error.message, /Gateway credits.*retry/);
        else assert.match(error.message, /AI_GATEWAY_API_KEY.*retry/);
        return true;
      });
    }
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

test("fillVectors resumes after a failed second batch without resending cached chunks", async (t) => {
  const { repo, commit } = landing(t);
  const sections = Array.from({ length: 97 }, (_, i) => `# Retry fixture section ${i}`);
  const sha = commit({ "docs/retry.md": sections.join("\n") });
  const batches: string[][] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const { input } = JSON.parse(String(options.body)) as { input: string[] };
    batches.push(input);
    if (batches.length === 2) return Response.json({}, { status: 503 });
    return Response.json({
      model: MODEL,
      data: input.map((_, index) => ({ index, embedding: new Array(1536).fill(1) })),
    });
  });
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    await buildRevision(db, repo, sha);
    await assert.rejects(fillVectors(db, sha, "fixture"), /Provider unavailable/);
    assert.deepEqual(
      batches.map((batch) => batch.length),
      [48, 48],
    );
    await assert.rejects(search(db, sha, "retry", "fixture"), /Incomplete vectors/);

    assert.equal(await fillVectors(db, sha, "fixture"), 49);
    assert.equal(await fillVectors(db, sha, "fixture"), 0);
    assert.deepEqual(
      batches.map((batch) => batch.length),
      [48, 48, 48, 1],
    );
    assert.deepEqual(batches[2], batches[1]);
    assert.deepEqual([batches[0], ...batches.slice(2)].flat().sort(), sections.sort());
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});
