import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Client } from "pg";
import { browser } from "../src/review/browser.ts";
import { material } from "../src/review/material.ts";
import { discovery, verification } from "../src/review/protocol.ts";
import { run } from "../src/review/run.ts";
import { landing } from "./landing.ts";
import { sample } from "./review-sample.ts";

const path = "src/checkout.ts";
const consent = {
  severity: "high",
  trigger: "Na visita sem consentimento",
  impact: "O navegador envia o evento sem autorização.",
  evidence: "A remoção do retorno permite chamar enviar sem aceite.",
  remedy: "Restaure a guarda antes do envio.",
};
const price = {
  severity: "medium",
  trigger: "Ao abrir a oferta",
  impact: "O preço exibido sobe de 150 para 999 reais.",
  evidence: "O valor passado à oferta mudou para 999.",
  remedy: "Restaure o preço de 150 reais.",
};

async function fixture(t: TestContext, changedPath = path) {
  const { repo, commit, put } = landing(t);
  const target = commit({
    [changedPath]:
      "function abrir(aceite) {\n  iniciar();\n  if (!aceite) return;\n  enviar();\n  oferta(150);\n}\n",
  });
  const head = commit({
    [changedPath]:
      "function abrir(aceite) {\n  iniciar();\n  registrar();\n  enviar();\n  oferta(999);\n}\n",
  });
  put(changedPath, "// not the reviewed revision");
  // Only the private result round trip is needed here; no database connection.
  let result: unknown;
  const db = {
    async query(sql: string, values: unknown[]) {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
      if (sql.includes("INSERT INTO review.reports")) result = values[1];
      if (sql.includes("LEFT JOIN review.reports"))
        return { rows: [{ result, scope: { mode: "diff" } }] };
      return { rows: [] };
    },
  } as Client;
  const [job] = await material(db, { pr: 42, target, head, modes: ["diff"] }, repo);
  assert.ok(job);
  return async (...responses: unknown[]) => {
    result = undefined;
    const calls: { system: string; input: unknown }[] = [];
    const report = await run(db, job, {
      key: "fixture",
      rerun: true,
      signal: new AbortController().signal,
      async send({ system, prompt, model }) {
        calls.push({ system, input: JSON.parse(prompt) });
        return { text: JSON.stringify(responses.shift()), usage: { model } };
      },
    });
    return { calls, report };
  };
}

test("run maps verifier positions to proposals, then to exact pinned sides and physical lines", async (t) => {
  const review = await fixture(t);
  const lines = [
    { anchor: 1, path, side: "base", line: 3, text: "  if (!aceite) return;" },
    { anchor: 2, path, side: "head", line: 3, text: "  registrar();" },
    { anchor: 3, path, side: "base", line: 5, text: "  oferta(150);" },
    { anchor: 4, path, side: "head", line: 5, text: "  oferta(999);" },
  ];
  const findings = [
    { anchor: 4, ...price },
    { anchor: 1, ...consent },
    { anchor: 2, ...price },
  ];
  const { calls, report } = await review({ findings }, { keep: [1, 2] });
  assert.deepEqual(calls, [
    { system: discovery, input: { lines } },
    { system: verification, input: { lines, candidates: findings } },
  ]);
  assert.equal(report.status, "reviewed");
  assert.deepEqual(report.findings, [
    { path, side: "head", line: 5, ...price },
    { path, side: "base", line: 3, ...consent },
  ]);
});

test("run distinguishes zero or rejected findings from invalid discovery and verifier output", async (t) => {
  const review = await fixture(t);
  const draft = { findings: [{ anchor: 1, ...consent }] };
  const cases = [
    ["reviewed", undefined, { findings: [] }],
    ["reviewed", undefined, draft, { keep: [] }],
    ["failed", "anchor", { findings: [{ anchor: 5, ...price }] }],
    ["failed", "schema", { findings: [{ anchor: 1, ...consent, remedy: "" }] }],
    ["failed", "position", draft, { keep: [2] }],
    ["failed", "schema", draft, { keep: [1], findings: [{ anchor: 4, ...price }] }],
  ] as const;
  for (const [status, failure, ...responses] of cases) {
    const { calls, report } = await review(...responses);
    assert.equal(calls.length, responses.length);
    assert.equal(report.status, status);
    assert.deepEqual(report.findings, []);
    assert.equal(report.failure, failure);
  }
});

test("run makes no request for an unsupported-only patch and does not mark it reviewed", async (t) => {
  const review = await fixture(t, "src/checkout.unknown");
  const { calls, report } = await review();
  assert.deepEqual(calls, []);
  assert.equal(report.status, "unreviewable");
  assert.deepEqual(report.findings, []);
});

test("browser compares a mobile failure only with complete head evidence and a pinned base replay", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-rules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "qa.json");
  const pins = { pr: 42, target: "a".repeat(40), base: "b".repeat(40), head: "c".repeat(40) };
  const report = sample(pins);
  const { headRun } = report;
  const [desktop, mobile] = headRun.results;
  assert.ok(desktop && mobile);
  const failed = {
    ...mobile,
    status: "fail",
    steps: mobile.steps.slice(0, 4),
    stoppedAt: "accepted",
    invariant: "click-time",
    activations: [
      ...mobile.activations.slice(0, 2),
      { ...mobile.activations[2], attribution: "invalid" },
    ],
    network: { checkout: 3, collector: 1, failedCollector: 0, blocked: 0 },
  };
  const attempt = "33333333-3333-4333-8333-333333333333";
  const baseRun = {
    ...headRun,
    sha: pins.base,
    attempt,
    name: `jv-${attempt.replaceAll("-", "")}`,
    folder: `${report.dir}/base-${pins.base}`,
  };
  const equivalent = t.mock.fn(() => report.versions.lock);
  function compare(first: object, replay = baseRun) {
    writeFileSync(
      file,
      JSON.stringify({
        ...report,
        status: "fail",
        headRun: { ...headRun, status: "fail", results: [first, failed] },
        baseRun: replay,
      }),
    );
    return browser(file, pins, equivalent);
  }
  const unavailable = {
    device: desktop.device,
    viewport: desktop.viewport,
    status: "inconclusive",
    reason: "Browser or evidence unavailable",
  };
  assert.equal(compare(unavailable).status, "inconclusive");
  assert.throws(() => compare(desktop, { ...baseRun, sha: pins.target }), /baseRun.sha/);
  assert.equal(equivalent.mock.callCount(), 0);
  const summary = compare(desktop);
  assert.equal(equivalent.mock.callCount(), 1);
  assert.equal(summary.status, "suspected");
  assert.equal(summary.head?.results[1].status, "fail");
  assert.equal(summary.base?.results[1].status, "pass");
});
