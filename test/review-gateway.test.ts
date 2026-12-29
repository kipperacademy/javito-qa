import assert from "node:assert/strict";
import { tracingChannel } from "node:diagnostics_channel";
import { test } from "node:test";
import { gateway, type Request } from "../src/review/gateway.ts";
import { verification } from "../src/review/protocol.ts";
import { reviewWire } from "./review-wire.ts";

const request: Request = {
  key: "synthetic-key",
  model: "fixture/reviewer",
  system: "Review only.",
  prompt: "Synthetic change https://example.invalid/diff",
  signal: new AbortController().signal,
};
const text = '{"findings":[]}';
const counts = { input: 13, cached: 5, output: 7 };
const usage = { model: request.model, uncachedInput: 8, cachedInput: 5, output: 7 };

// Mock below both SDKs so retries, credential selection, and auxiliary requests are observable.
test("gateway posts once with pinned destination, explicit identity and only the two messages", async (t) => {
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
  const prose = { type: "string", minLength: 4, maxLength: 500 };
  assert.deepEqual(JSON.parse(String(post.init.body)), {
    providerOptions: { openai: { strictJsonSchema: true } },
    responseFormat: {
      name: "discovery",
      type: "json",
      schema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        required: ["findings"],
        additionalProperties: false,
        properties: {
          findings: {
            type: "array",
            maxItems: 12,
            items: {
              type: "object",
              required: ["anchor", "severity", "trigger", "impact", "evidence", "remedy"],
              additionalProperties: false,
              properties: {
                anchor: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
                severity: { type: "string", enum: ["high", "medium"] },
                trigger: prose,
                impact: prose,
                evidence: prose,
                remedy: prose,
              },
            },
          },
        },
      },
    },
    headers: { "user-agent": "ai/7.1.22" },
    toolChoice: { type: "none" },
    maxOutputTokens: 16_384,
    prompt: [
      { role: "system", content: request.system },
      { role: "user", content: [{ type: "text", text: request.prompt }] },
    ],
  });
});

test("gateway requests strict verifier selection only and returns no reasoning or draft", async (t) => {
  const selected = '{"keep":[1]}';
  const raw = await reviewWire("draft-marker", counts).json();
  raw.content.unshift({ type: "reasoning", text: "reasoning-marker" });
  raw.content.push({ type: "text", text: selected });
  const wire = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json({ ...raw, structuredOutputText: selected }),
  );
  assert.deepEqual(await gateway({ ...request, system: verification }), { text: selected, usage });
  assert.equal(wire.mock.callCount(), 1);
  const body = JSON.parse(String(wire.mock.calls[0]?.arguments[1]?.body));
  assert.deepEqual(body.providerOptions, { openai: { strictJsonSchema: true } });
  assert.deepEqual(body.responseFormat, {
    name: "verification",
    type: "json",
    schema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      required: ["keep"],
      additionalProperties: false,
      properties: {
        keep: { type: "array", maxItems: 12, items: { type: "integer", minimum: 1, maximum: 12 } },
      },
    },
  });
});

test("gateway accepts a schema-valid structured answer without a separate text part", async (t) => {
  const raw = await reviewWire("", counts).json();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...raw, content: [], structuredOutputText: text }),
  );
  assert.deepEqual(await gateway(request), { text, usage });
});

test("Gateway takes only the reported USD total, preferring the amount including surcharges", async (t) => {
  const raw = await reviewWire(text, counts).json();
  const mock = [
    { cost: "0.03", marketCost: "0.04", surchargeCost: "0.01", gatewayCost: "0.04" },
    { cost: "0" },
    { cost: "secret-marker" },
    { marketCost: "0.04" },
  ];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...raw, providerMetadata: { gateway: mock.shift() } }),
  );
  for (const usd of ["0.04", "0", undefined, undefined]) {
    const result = await gateway(request);
    assert.deepEqual(result, {
      text,
      usage,
      ...(usd !== undefined && { estimate: { usd, pricingVersion: "gateway-metadata-v1" } }),
    });
  }
});

test("gateway bounds streamed bytes before parsing even for padded valid JSON", async (t) => {
  const limit = 1024 * 1024;
  const raw = await reviewWire(text, counts).json();
  raw.content.unshift({ type: "reasoning", text: "é" });
  const json = JSON.stringify(raw);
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
  assert.deepEqual(await gateway(request), { text, usage });
  assert.deepEqual(await gateway(request), {
    failure: "gateway-size",
    usage: { model: request.model },
  });
  assert.equal(cancelled, true);
});

test("gateway returns no partial, filtered, tool or failed completions but retains usage", async (t) => {
  let finishReason = "";
  const wire = t.mock.method(globalThis, "fetch", async () =>
    reviewWire("partial", { ...counts, finishReason }),
  );
  const reasons = [
    ["length", "finish-length"],
    ["content-filter", "finish-filter"],
    ["tool-calls", "finish-tools"],
    ["error", "finish-error"],
    ["other", "finish-other"],
    ["untrusted-marker", "finish-other"],
  ] as const;
  for (const [reason, failure] of reasons) {
    finishReason = reason;
    assert.deepEqual(await gateway(request), { usage, failure });
  }
  assert.equal(wire.mock.callCount(), reasons.length);
});

test("gateway distinguishes missing counters from reported zero and does not infer cache splits", async (t) => {
  const responses = [
    reviewWire(text),
    reviewWire(text, { input: 42, output: 0 }),
    reviewWire(text, { input: 0, cached: 0 }),
    reviewWire(text, { cached: 4, output: -1 }),
  ];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  const { model } = request;
  for (const usage of [
    { model },
    { model, output: 0 },
    { model, uncachedInput: 0, cachedInput: 0 },
    { model, cachedInput: 4 },
  ]) {
    assert.deepEqual(await gateway(request), { text, usage });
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
    [new Response("invalid JSON"), "gateway-envelope", missing],
    [new Response(Uint8Array.of(255)), "gateway-envelope", missing],
    [new Response(null), "gateway-envelope", missing],
    [Response.json({ ...raw, finishReason: null }), "gateway-envelope", usage],
    [Response.json(raw, { status: 400 }), "gateway-http", usage],
    [Response.json({ error: { message: request.key } }, { status: 401 }), "access", missing],
    [Response.json(raw, { status: 403 }), "access", usage],
    [new Response("invalid JSON", { status: 408 }), "timeout", missing],
    [Response.json(raw, { status: 429 }), "rate-limit", usage],
    [
      Response.json({ ...raw, error: { message: request.key } }, { status: 503 }),
      "gateway-http",
      usage,
    ],
    [Response.json(raw, { status: 504 }), "timeout", usage],
    [Response.json({ ...raw, error: { message: request.key } }), "gateway-error", usage],
    [Response.json({ ...raw, warnings: { message: request.key } }), "sdk", usage],
    [Response.json({ ...raw, structuredOutputText: {} }), "gateway-content", usage],
    [
      Response.json({ ...raw, content: [...raw.content, { type: "error", error: "invalid" }] }),
      "gateway-content",
      usage,
    ],
    [Response.json({ ...raw, content: null }), "gateway-content", usage],
    [Response.json({ ...raw, content: [{ type: "text", text: 123 }] }), "gateway-content", usage],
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

test("gateway distinguishes model output failures without leaking content or retrying", async (t) => {
  const draft = {
    anchor: 1,
    severity: "medium",
    trigger: "Ao abrir a oferta",
    impact: "O preço está errado.",
    evidence: "O valor mudou.",
    remedy: "Restaure o preço.",
  };
  const cases = [
    [request.system, "   ", "empty"],
    [request.system, `\`\`\`json\n${text}\n\`\`\``, "json"],
    [request.system, '{"findings":[],"untrusted-marker":true}', "schema"],
    [request.system, JSON.stringify({ findings: [{ ...draft, anchor: 0 }] }), "anchor"],
    [
      request.system,
      JSON.stringify({ findings: [{ ...draft, evidence: "untrusted-marker@example.org" }] }),
      "sensitive",
    ],
    [verification, text, "schema"],
    [verification, '{"keep":[0]}', "position"],
    [verification, '{"keep":[1],"rewrite":"untrusted-marker"}', "schema"],
  ] as const;
  let answer = "";
  const wire = t.mock.method(globalThis, "fetch", async () => reviewWire(answer, counts));
  for (const [system, content, failure] of cases) {
    answer = content;
    assert.deepEqual(await gateway({ ...request, system }), { failure, usage });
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
      ...(await reviewWire(text, counts).json()),
      warnings: [{ type: "other", message: request.prompt }],
    }),
  );
  assert.deepEqual(await gateway(request), { text, usage });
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
