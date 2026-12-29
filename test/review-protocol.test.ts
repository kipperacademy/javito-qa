import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { candidates, confirmed, ProtocolError, version } from "../src/review/protocol.ts";
import { saved } from "../src/review/service.ts";

const item = {
  anchor: 1,
  severity: "high",
  trigger: "Ao escolher a oferta",
  impact: "A compra não abre.",
  evidence: "O botão perdeu o destino.",
  remedy: "Restaure o endereço da oferta.",
};
const draft = (edit = {}) => JSON.stringify({ findings: [{ ...item, ...edit }] });

test("discovery errors disclose only a fixed code, not model text or schema diagnostics", () => {
  assert.equal(version, "landing-shadow-v2");
  for (const [text, code] of [
    ["  ", "empty"],
    ["untrusted-marker {", "json"],
    [draft({ "untrusted-marker": true }), "schema"],
    [draft({ severity: "untrusted-marker" }), "schema"],
    [draft({ remedy: "   " }), "schema"],
    [draft({ anchor: 0 }), "anchor"],
    [draft({ anchor: 2 }), "anchor"],
    [draft({ impact: "untrusted-marker@example.org" }), "sensitive"],
    [draft({ evidence: "untrusted-marker\u202e" }), "sensitive"],
    [draft({ remedy: "https://untrusted-marker.invalid" }), "sensitive"],
    [draft({ trigger: "[REDACTED] untrusted-marker" }), "sensitive"],
  ] as const) {
    assert.throws(
      () => candidates(text, 1),
      (error) => {
        assert.ok(error instanceof ProtocolError);
        assert.equal(error.code, code);
        assert.equal(error.message, code);
        assert.deepEqual(JSON.parse(JSON.stringify(error)), { code });
        return true;
      },
    );
  }
});

test("verification enforces selection-only schema and bounds against the actual batch", () => {
  const proposals = candidates(draft(), 1);
  assert.deepEqual(confirmed('{"keep":[1]}', proposals), [item]);
  for (const [text, code] of [
    ['{"keep":[1],"untrusted-marker":true}', "schema"],
    ['{"keep":["1"]}', "schema"],
    ['{"keep":[0]}', "position"],
    ['{"keep":[2]}', "position"],
    ['{"keep":[1,1]}', "position"],
    ['{"keep":[13]}', "position"],
  ] as const) {
    assert.throws(() => confirmed(text, proposals), { code, message: code });
  }
});

test("saved failed reports retain v1 and v2 recovery guidance without inference", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected request");
  });
  for (const [failure, guidance] of [
    ["response", /protocol/],
    ["gateway-envelope", /Gateway SDK/],
    ["sdk", /AI SDK/],
    ["finish-length", /token limit/],
    ["json", /JSON/],
    ["schema", /schema/],
    ["anchor", /anchor/],
    ["position", /verifier/],
    ["sensitive", /discarded/],
  ] as const) {
    const row = {
      scope: { mode: "diff", coverage: {} },
      result: { status: "failed", findings: [], failure },
    };
    const db = {
      async query(sql: string) {
        assert.match(sql, /^SELECT/);
        return { rows: sql.includes("review.reports") ? [row] : [] };
      },
    } as Client;
    const output = await saved(db, "fixture");
    assert.equal(output.status, "incomplete");
    assert.equal(output.reports[0]?.failure, failure);
    assert.match(output.comparison[0]?.recovery ?? "", guidance);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
