import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { gateway } from "../src/review/gateway.ts";
import type { Material } from "../src/review/material.ts";
import { discovery, model, verification, version } from "../src/review/protocol.ts";
import { run } from "../src/review/run.ts";
import { reviewWire } from "./review-wire.ts";

const key = "explicit-marker";
const counts = { input: 17, cached: 5, output: 2 };

test("gateway isolates explicit credentials and rejects tool calls even on stop", async (t) => {
  const fallback = t.mock.fn(() => "ambient-marker");
  t.mock.property(process, "env", {
    VERCEL: "1",
    get VERCEL_OIDC_TOKEN() {
      return fallback();
    },
    get AI_GATEWAY_API_KEY() {
      return fallback();
    },
    VERCEL_PROJECT_ID: "project-marker",
    VERCEL_DEPLOYMENT_ID: "deployment-marker",
    VERCEL_REGION: "region-marker",
    VERCEL_ENV: "environment-marker",
  });
  const request = { model, system: discovery, prompt: "{}", signal: new AbortController().signal };
  const raw = await reviewWire('{"findings":[]}', counts).json();
  // Even a stop response with seemingly valid JSON must not admit a tool call.
  raw.content.push({ type: "tool-call", toolCallId: "1", toolName: "tool-marker", input: "{}" });
  let post: { url: string; init: RequestInit } | undefined;
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    post = { url, init };
    return Response.json(raw);
  });
  assert.deepEqual(await gateway({ ...request, key: "" }), { failure: "access", usage: { model } });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await gateway({ ...request, key }), {
    failure: "gateway-content",
    usage: { model, uncachedInput: 12, cachedInput: 5, output: 2 },
  });
  assert.equal(fallback.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(post);
  const { authorization, ...headers } = Object.fromEntries(new Headers(post.init.headers));
  assert.equal(authorization, `Bearer ${key}`);
  assert.doesNotMatch(JSON.stringify({ url: post.url, headers, body: post.init.body }), /-marker/);
});

const path = "src/checkout.ts";
const input: Material["input"] = {
  lines: [{ anchor: 1, path, line: 3, side: "head", text: "source-marker" }],
  browser: undefined,
};
const job: Material = {
  input,
  fingerprint: "d".repeat(64),
  scope: {
    pr: 42,
    target: "a".repeat(40),
    base: "a".repeat(40),
    head: "b".repeat(40),
    mode: "diff",
    model,
    version,
    inputBytes: Buffer.byteLength(JSON.stringify(input)),
    coverage: {
      changedLines: 1,
      includedPaths: [path],
      excludedFiles: 0,
      omittedFiles: 0,
      queries: 0,
      citations: [],
      browser: "not supplied",
    },
  },
};
const draft = {
  anchor: 1,
  severity: "high",
  trigger: "Ao escolher a oferta draft-marker",
  impact: "A compra não abre.",
  evidence: "O botão perdeu o destino.",
  remedy: "Restaure o endereço da oferta.",
};

for (const stage of ["discover", "verify"]) {
  test(`run fails closed on extra ${stage} fields without logging or storing raw data`, async (t) => {
    t.mock.property(process, "env", {});
    const db = new Client();
    const log = t.mock.method(console, "error", () => {});
    const attempts: unknown[][] = [];
    let result: unknown;
    const query = t.mock.method(db, "query", async (sql: string, values: unknown[]) => {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
      if (sql.includes("INSERT INTO telemetry.attempts")) attempts.push(values);
      if (sql.includes("INSERT INTO review.reports")) result = values[1];
      if (sql.includes("FROM review.jobs"))
        return { rows: [{ scope: job.scope, fingerprint: job.fingerprint, result }] };
      return { rows: [] };
    });
    const prompts: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      prompts.push(JSON.parse(String(init.body)).prompt);
      const output =
        stage === "discover"
          ? { findings: [{ ...draft, path: "untrusted-marker" }] }
          : prompts.length === 1
            ? { findings: [draft] }
            : { keep: [1], rewrite: "untrusted-marker" };
      const raw = await reviewWire(JSON.stringify(output), counts).json();
      raw.content.unshift({ type: "reasoning", text: "reasoning-marker" });
      return Response.json(raw);
    });
    const report = await run(db, job, { key, signal: new AbortController().signal, rerun: true });
    assert.equal(report.status, "failed");
    assert.equal(report.failure, "schema");
    assert.deepEqual(report.findings, []);
    const messages = (system: string, data: unknown) => [
      { role: "system", content: system },
      { role: "user", content: [{ type: "text", text: JSON.stringify(data) }] },
    ];
    const expected = [messages(discovery, input)];
    if (stage === "verify")
      expected.push(messages(verification, { ...input, candidates: [draft] }));
    assert.deepEqual(prompts, expected);
    assert.equal(attempts.length, expected.length);
    assert.deepEqual(attempts.at(-1)?.slice(2, 4), [`shadow_diff_${stage}`, "failed"]);
    assert.deepEqual(attempts.at(-1)?.slice(5, 9), [model, 12, 5, 2]);
    const logs = log.mock.calls.map((call) => call.arguments);
    const statements = query.mock.calls.map((call) => call.arguments);
    assert.doesNotMatch(JSON.stringify({ logs, statements, report }), /-marker/);
  });
}
