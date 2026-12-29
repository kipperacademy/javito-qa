import assert from "node:assert/strict";
import test from "node:test";
import { parseReview } from "../src/review/command.ts";
import { candidates, confirmed } from "../src/review/protocol.ts";

test("a comparison is local until opt-in; browser evidence never activates sandbox", () => {
  const args = ["42", "a".repeat(40), "b".repeat(40)];
  const comparison = parseReview([...args, "--compare", "--qa", "qa.json"]);
  assert.deepEqual(comparison.selection.modes, ["diff", "context", "browser"]);
  assert.equal(comparison.live, false);
  assert.deepEqual(parseReview(args).selection.modes, ["diff"]);
  for (const bad of [
    ["--context", "--compare"],
    ["--live", "--live"],
    ["--rerun"],
    ["--qa", "--live"],
  ])
    assert.throws(() => parseReview([...args, ...bad]), /Usage/);
});

test("only verified, distinct candidates survive; invalid positions and unsafe prose fail closed", () => {
  const item = {
    anchor: 1,
    trigger: "No primeiro clique",
    impact: "A compra falha.",
    severity: "high",
    evidence: "O link fica vazio.",
    remedy: "Restaure o endereço do pagamento.",
  };
  const proposed = candidates(
    JSON.stringify({ findings: [item, item, { ...item, anchor: 2 }] }),
    2,
  );
  assert.deepEqual(confirmed('{"keep":[1,2]}', proposed), [item]);
  assert.deepEqual(confirmed('{"keep":[]}', proposed), []);
  for (const bad of [
    { anchor: 0 },
    { anchor: 3 },
    { extra: true },
    { severity: "style" },
    { trigger: "test@example.org" },
    { evidence: "`password:` fixture-marker" },
    { evidence: "<strong>password</strong><span>: fixture-marker</span>" },
    { evidence: "[password](#setup): fixture-marker" },
    { evidence: "<strong>password</strong><span>:</span> fixture-marker" },
    { evidence: "**password**: fixture-marker" },
    { impact: "O valor de `senha`: fixture-marker" },
    { trigger: "O valor de <strong>token</strong>: fixture-marker" },
    { remedy: "__API_KEY__: fixture-marker" },
    { remedy: "\u001b[2mAbc" },
  ])
    assert.throws(() => candidates(JSON.stringify({ findings: [{ ...item, ...bad }] }), 2));
  assert.throws(() => confirmed('{"keep":[4]}', proposed));
});
