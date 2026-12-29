import assert from "node:assert/strict";
import { tracingChannel } from "node:diagnostics_channel";
import { test } from "node:test";
import { gateway, type Request } from "../src/review/gateway.ts";
import { reviewWire } from "./review-wire.ts";

const request: Request = {
  key: "synthetic-key",
  model: "fixture/reviewer",
  system: "Review only.",
  prompt: "Synthetic change https://example.invalid/diff",
  signal: new AbortController().signal,
};
const counts = { input: 13, cached: 5, output: 7 };
const usage = { model: request.model, uncachedInput: 8, cachedInput: 5, output: 7 };

// Mock below both SDKs so retries, credential selection, and auxiliary requests are observable.
test("gateway posts once with pinned destination, explicit identity and only the two messages", async (t) => {
  const text = "  not JSON!\n";
  const posts: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    posts.push({ url, init });
    return reviewWire(text, counts);
  });
  assert.deepEqual(await gateway(request), { text, usage });
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.ok(post);
  assert.equal(post.url, "https://ai-gateway.vercel.sh/v4/ai/language-model");
  assert.equal(post.init.method, "POST");
  assert.equal(post.init.redirect, "error");
  assert.ok(post.init.signal instanceof AbortSignal);
  assert.notEqual(post.init.signal, request.signal);
  assert.deepEqual(Object.fromEntries(new Headers(post.init.headers)), {
    authorization: `Bearer ${request.key}`,
    "content-type": "application/json",
    "ai-gateway-auth-method": "api-key",
    "ai-gateway-protocol-version": "0.0.1",
    "ai-language-model-id": request.model,
    "ai-language-model-specification-version": "4",
    "ai-language-model-streaming": "false",
  });
  assert.deepEqual(JSON.parse(String(post.init.body)), {
    headers: { "user-agent": "ai/7.1.22" },
    toolChoice: { type: "none" },
    maxOutputTokens: 16_384,
    prompt: [
      { role: "system", content: request.system },
      { role: "user", content: [{ type: "text", text: request.prompt }] },
    ],
  });
});

test("gateway bounds streamed bytes before parsing even for padded valid JSON", async (t) => {
  const limit = 1024 * 1024;
  const json = await reviewWire("é", counts).text();
  const padded = Buffer.from(json + " ".repeat(limit - Buffer.byteLength(json)));
  let cancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(padded);
      controller.enqueue(Buffer.from(" "));
      controller.enqueue(Buffer.from(" "));
    },
    pull(controller) {
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const responses = [
    new Response(padded),
    new Response(oversized, { headers: { "content-length": "1" } }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  assert.deepEqual(await gateway(request), { text: "é", usage });
  assert.deepEqual(await gateway(request), {
    failure: "response",
    usage: { model: request.model },
  });
  assert.equal(cancelled, true);
});

test("gateway returns no partial, filtered, tool or failed completions but retains usage", async (t) => {
  let finishReason = "";
  const wire = t.mock.method(globalThis, "fetch", async () =>
    reviewWire("partial", { ...counts, finishReason }),
  );
  const reasons = ["length", "content-filter", "tool-calls", "error", "other"];
  for (finishReason of reasons)
    assert.deepEqual(await gateway(request), { usage, failure: "response" });
  assert.equal(wire.mock.callCount(), reasons.length);
});

test("gateway distinguishes missing counters from reported zero and does not infer cache splits", async (t) => {
  const responses = [
    reviewWire("ok"),
    reviewWire("ok", { input: 42, output: 0 }),
    reviewWire("ok", { input: 0, cached: 0 }),
    reviewWire("ok", { cached: 4, output: -1 }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  const { model } = request;
  for (const usage of [
    { model },
    { model, output: 0 },
    { model, uncachedInput: 0, cachedInput: 0 },
    { model, cachedInput: 4 },
  ]) {
    assert.deepEqual(await gateway(request), { text: "ok", usage });
  }
});

test("gateway does not retry transport, redirect, HTTP, or malformed response failures", async (t) => {
  const raw = await reviewWire("not for release", counts).json();
  const missing = { model: request.model };
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(Error(request.prompt));
    },
  });
  const cases = [
    [
      new Response(null, { status: 307, headers: { location: "https://example.invalid/" } }),
      "transport",
      missing,
    ],
    [new Response("invalid JSON"), "response", missing],
    [Response.json({ error: { message: request.key } }, { status: 401 }), "access", missing],
    [Response.json(raw, { status: 403 }), "access", usage],
    [new Response("invalid JSON", { status: 408 }), "timeout", missing],
    [Response.json(raw, { status: 429 }), "rate-limit", usage],
    [
      Response.json({ ...raw, error: { message: request.key } }, { status: 503 }),
      "transport",
      usage,
    ],
    [Response.json(raw, { status: 504 }), "timeout", usage],
    [Response.json({ ...raw, error: { message: request.key } }), "response", usage],
    [
      Response.json({ ...raw, content: [...raw.content, { type: "error", error: "invalid" }] }),
      "response",
      usage,
    ],
    [Response.json({ ...raw, content: null }), "response", usage],
    [Response.json({ ...raw, content: [{ type: "text", text: 123 }] }), "response", usage],
    [new Response(broken), "transport", missing],
    [undefined, "transport", missing],
  ] as const;
  let next: Response | undefined;
  const wire = t.mock.method(globalThis, "fetch", async () => {
    if (!next) throw Error(request.prompt);
    return next;
  });
  for (const [response, failure, usage] of cases) {
    next = response;
    assert.deepEqual(await gateway(request), { failure, usage });
  }
  assert.equal(wire.mock.callCount(), cases.length);
});

test("gateway suppresses SDK warnings, telemetry and diagnostic traces", async (t) => {
  const logger = globalThis.AI_SDK_LOG_WARNINGS;
  const integrations = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS;
  const observed = t.mock.fn();
  const trace = tracingChannel("ai:telemetry").start;
  trace.subscribe(observed);
  t.after(() => {
    trace.unsubscribe(observed);
    globalThis.AI_SDK_LOG_WARNINGS = logger;
    globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = integrations;
  });
  globalThis.AI_SDK_LOG_WARNINGS = observed;
  globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = [{ onStart: observed }];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      ...(await reviewWire("ok", counts).json()),
      warnings: [{ type: "other", message: request.prompt }],
    }),
  );
  assert.deepEqual(await gateway(request), { text: "ok", usage });
  assert.equal(observed.mock.callCount(), 0);
});

test("gateway rejects missing keys and cancellation before sending, and propagates mid-call abort", async (t) => {
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  const wire = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    signal = init.signal ?? undefined;
    controller.abort();
    return reviewWire("stale", counts);
  });
  const missing = { model: request.model };
  assert.deepEqual(await gateway({ ...request, key: "" }), { usage: missing, failure: "access" });
  assert.deepEqual(await gateway({ ...request, key: "  " }), { usage: missing, failure: "access" });
  assert.deepEqual(await gateway({ ...request, signal: AbortSignal.abort() }), {
    usage: missing,
    failure: "timeout",
  });
  assert.equal(wire.mock.callCount(), 0);
  assert.deepEqual(await gateway({ ...request, signal: controller.signal }), {
    usage,
    failure: "timeout",
  });
  assert.equal(wire.mock.callCount(), 1);
  assert.equal(signal?.aborted, true);
});

test("gateway supplies a short deadline even without caller cancellation", async (t) => {
  const deadline = new AbortController();
  let delay = 0;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    delay = ms;
    return deadline.signal;
  });
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    deadline.abort();
    aborted = init.signal?.aborted === true;
    throw Error("timeout");
  });
  assert.deepEqual(await gateway(request), { usage: { model: request.model }, failure: "timeout" });
  assert.ok(delay > 0 && delay <= 30_000);
  assert.equal(aborted, true);
});
