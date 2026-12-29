import assert from "node:assert/strict";
import { test } from "node:test";
import { render } from "../src/review/render.ts";

const human = ["terminal", "actions", "markdown"] as const;
const refs = { base: "origin/main", head: "feature/consent" };
const scope = {
  mode: "browser",
  target: "a".repeat(40),
  base: "b".repeat(40),
  head: "c".repeat(40),
  coverage: {
    changedLines: 2,
    includedPaths: ["src/checkout.ts"],
    excludedFiles: 1,
    omittedFiles: 0,
    queries: 1,
    unqueriedPaths: 0,
    unmapped: 1,
    citations: [{ path: "src/consent.ts", start: 8, end: 12, side: "base" }],
    flows: [
      { id: "F01", gaps: 1 },
      { id: "F22", gaps: 0 },
    ],
    browser: "not supplied",
  },
};
const replay = `sentinela review --base ${scope.target} --head ${scope.head} --mode browser`;
const finding = {
  path: "src/checkout.ts",
  line: 84,
  side: "head",
  severity: "high",
  trigger: "Ao abrir a página.",
  impact: "Envia o evento sem consentimento.",
  evidence: "A guarda foi removida.",
  remedy: "Restaure a guarda.",
};
const report = {
  id: "review-id",
  status: "reviewed",
  mode: "browser",
  reused: true,
  elapsedMs: 129,
  attempts: [
    {
      id: "attempt-a",
      stage: "discover",
      outcome: "succeeded",
      usd: "0.002500",
      pricing: "estimate",
    },
    { id: "attempt-b", stage: "verify", outcome: "succeeded", usd: "0.001", pricing: "receipt" },
  ],
  scope: {
    ...scope,
    coverage: {
      ...scope.coverage,
      browser: {
        status: "inconclusive",
        flows: ["F01", "F02", "F03"],
        infrastructure: { cleanup: true },
        head: {
          status: "fail",
          results: [
            { device: "desktop", status: "pass" },
            { device: "mobile", status: "fail", invariant: "consent", stoppedAt: "refused" },
          ],
        },
        base: {
          status: "inconclusive",
          results: [
            { device: "desktop", status: "pass" },
            { device: "mobile", status: "inconclusive" },
          ],
        },
        limitations: ["Chromium only."],
      },
    },
  },
  findings: [
    finding,
    { ...finding, severity: "medium", line: 18, side: "base", remedy: "Restaure a verificação." },
  ],
};
const output = {
  status: "partial",
  requestId: "request-id",
  refs,
  replay,
  comparison: [{ id: report.id, partialCoverage: true }],
  reports: [report],
};

test("terminal puts the outcome first and reserves full pins and individual charges for JSON", () => {
  const copy = structuredClone(output);
  const text = render(output, "terminal");
  assert.match(
    text,
    /^Cobertura parcial · bbbbbbb → ccccccc\nProblemas verificados: 2 · Alta: 1 · Média: 1/,
  );
  assert.match(text, /execução reutilizada.*sentinela review show review-id --format json/);
  assert.ok(text.includes(finding.remedy));
  for (const detail of [
    scope.target,
    scope.base,
    scope.head,
    replay,
    "request-id",
    "129 ms",
    "USD 0.001",
    "attempt-a",
  ])
    assert.ok(!text.includes(detail), detail);
  const { usage, ...raw } = JSON.parse(render(output, "json"));
  assert.deepEqual(raw, copy);
  assert.equal(usage.pricing, "estimate");
  assert.equal(usage.usd.min, 0.0035);
  assert.deepEqual(output, copy);
});

test("actions lists only verified remedies, plus coverage and the regression table", () => {
  const text = render(output, "actions");
  assert.equal(text.match(/^- \[ \]/gm)?.length, 2);
  assert.match(text, /- \[ \] Alta · src\/checkout.ts:84 \(head\)\n +Restaure a guarda\./);
  assert.match(text, /- \[ \] Média · src\/checkout.ts:18 \(base\)\n +Restaure a verificação\./);
  assert.doesNotMatch(text, /Gatilho|Impacto/);
  assert.match(text, /Cobertura parcial/);
  assert.match(text, /Regressões: comparação inconclusiva/);
  assert.match(text, /Falha em mobile: refused · consent/);
  assert.match(text, /fluxos não testados: F22/);
});

test("a historical pass with no base never appears as a stable comparison", () => {
  const old = {
    ...report,
    scope: {
      ...report.scope,
      coverage: {
        ...report.scope.coverage,
        browser: {
          status: "pass",
          infrastructure: { cleanup: true },
          head: {
            status: "pass",
            results: ["desktop", "mobile"].map((device) => ({
              device,
              status: "pass",
              steps: ["home"],
            })),
          },
        },
      },
    },
  };
  for (const format of human) {
    const text = render({ ...output, reports: [old] }, format);
    assert.match(text, /A base não foi testada/);
    assert.match(text, /\| Etapa +\| Dispositivo +\| Base +\| Atual +\| Resultado +\|\n\|-/);
    assert.match(text, /\| Início +\| desktop \+ mobile +\| — +\| passou +\| Sem base +\|/);
    assert.doesNotMatch(text, /Estável|nenhuma observada/);
  }
});

test("render markdown groups complete private findings by mode", () => {
  const diff = {
    ...report,
    id: "diff-id",
    scope: { ...scope, mode: "diff" },
    mode: "diff",
    findings: [],
  };
  const text = render({ ...output, reports: [diff, report] }, "markdown");
  assert.match(text, /^# Cobertura parcial.*## Modo: diff.*QA não executado.*## Modo: browser/s);
  for (const field of [finding.trigger, finding.impact, finding.evidence, finding.remedy])
    assert.ok(text.includes(field));
});

test("render browser preflight describes paid operations, citations and both transfers without results", () => {
  const transfer = {
    head: { files: 2, bytes: 120, lock: "head-lock" },
    base: { files: 1, bytes: 83, lock: "base-lock" },
  };
  for (const format of human) {
    const text = render(
      {
        status: "preflight only, not reviewed",
        scopes: [scope],
        refs,
        replay,
        qa: { notRun: ["F22"], transfer },
      },
      format,
    );
    for (const field of [
      "preflight",
      replay,
      "src/consent.ts:8-12 (base)",
      "F01",
      "F22",
      "120 bytes",
      "83 bytes",
      "head-lock",
      "base-lock",
      "AI Gateway",
      "Vercel Sandbox",
    ])
      assert.ok(text.includes(field), field);
    assert.doesNotMatch(text, /achado verificado|limpeza confirmada|\[ \]|undefined/);
  }
});

test("render distinguishes no eligible lines, failed inference, QA-only cancellation and zero findings", () => {
  const diff = { ...report, mode: "diff", scope: { ...scope, mode: "diff" }, findings: [] };
  for (const format of human) {
    const empty = render(
      { status: "incomplete", reports: [{ ...diff, status: "unreviewable" }] },
      format,
    );
    assert.match(empty, /Sem linhas elegíveis/);
    const failed = render(
      {
        status: "incomplete",
        reports: [{ ...diff, status: "failed", failure: "timeout" }],
        comparison: [{ id: diff.id, recovery: "Check the Gateway." }],
        next: "Retry --live --rerun",
      },
      format,
    );
    assert.match(failed, /Falha na inferência: timeout.*Check the Gateway.*--live --rerun/s);
    const cancelled = render(
      {
        status: "cancelled",
        scopes: [scope],
        qa: {
          id: "qa-id",
          attempts: ["qa-attempt"],
          status: "cancelled",
          cleanup: false,
          next: "Check charges.",
        },
        next: "Confirm cleanup.",
      },
      format,
    );
    assert.match(
      cancelled,
      /cancelada.*qa-id.*limpeza NÃO confirmada.*qa-attempt.*Check charges.*Confirm cleanup/s,
    );
    assert.doesNotMatch(empty + failed + cancelled, /Nenhum achado verificado|\[ \]/);
    assert.match(
      render({ status: "reviewed", reports: [diff] }, format),
      /Nenhum achado verificado/,
    );
  }
});

test("render treats even pins, recovery text, paths and model prose as untrusted data", () => {
  const hostile =
    "\u001b]8;;https://bad.example\u0007\r\n- [ ] fake\u202e\u2028<script>![x](y) `x` @name";
  const payload = {
    ...output,
    refs: { base: hostile, head: hostile },
    replay: hostile,
    next: hostile,
    qa: { file: hostile },
    reports: [{ ...report, findings: [{ ...finding, path: hostile, remedy: hostile }] }],
  };
  for (const format of human) {
    const text = render(payload, format);
    assert.doesNotMatch(text, /[\p{Cf}\p{Zl}\p{Zp}]|\p{Cc}(?<!\n)|\n- \[ \] fake/u);
    if (format !== "terminal") assert.doesNotMatch(text, /<script>|!\[x\]|`x`|@name|https:\/\//);
  }
  const { usage, ...raw } = JSON.parse(render(payload, "json"));
  assert.ok(usage);
  assert.deepEqual(raw, payload);
});
