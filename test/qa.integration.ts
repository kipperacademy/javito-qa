import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { loadConfig, SetupError } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { planFlows } from "../src/index/flows.ts";
import { buildRevision } from "../src/index/revision.ts";
import { qaScope } from "../src/qa/command.ts";
import { runLive } from "../src/qa/run.ts";
import { landing } from "./landing.ts";
import { provider } from "./qa-provider.ts";

test("preflight preserves missing smoke anchors and flags unmapped/omitted coverage", async (t) => {
  const { repo, commit } = landing(t);
  const base = commit({ "tests/analytics/consent.test.ts": "test('consent',()=>{});" });
  const head = commit({
    "tests/analytics/consent.test.ts": null,
    "src/unknown.ts": "export const a=1;",
    ".env": "fixture",
  });
  const db = await connect(loadConfig(), "app");
  try {
    await db.query("BEGIN");
    for (const sha of [base, head]) await buildRevision(db, repo, sha);
    const plan = await planFlows(db, repo, base, base, head);
    const { coverage, flows } = qaScope(plan);
    const consent = flows.find((f) => f.id === "F02");
    assert.ok(consent?.missingAnchors.includes("tests/analytics/consent.test.ts"));
    assert.equal(consent?.matched, true);
    assert.equal(coverage.excludedChanges, 1);
    assert.equal(coverage.unmappedCount, 1);
    assert.match(coverage.advice, /missing anchors/);
  } finally {
    await db.query("ROLLBACK");
    await db.end();
  }
});

const head = "a".repeat(40);
const base = "b".repeat(40);
const input = {
  dependencies: [{ path: "package.json", content: Buffer.from("{}") }],
  files: [{ path: "src/head.ts", content: Buffer.from("untrusted") }],
  lockDigest: "pin",
};

for (const mode of [
  "pass",
  "fail",
  "access",
  "unsafe",
  "build",
  "cleanup",
  "lost",
  "orphan",
  "unavailable",
]) {
  test(`QA attempt isolation, replay, cleanup and ledger: ${mode}`, async (t) => {
    const { events, create } = provider(mode === "unavailable" ? "fail" : mode);
    const names: string[] = [];
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof create>[0]) => {
      names.push(options.name ?? "");
      if (mode === "lost" && names.length === 2) throw Error("lost head response");
      return create(options);
    });
    const db = await connect(loadConfig(), "app");
    try {
      await db.query("BEGIN");
      const job = {
        db,
        credentials: {
          teamId: "secret-marker",
          token: "secret-marker",
          projectId: "secret-marker",
        },
        cancel: new AbortController().signal,
      };
      const report = await runLive(
        job,
        421,
        head,
        base,
        input,
        () => {
          if (mode === "unavailable") throw new SetupError("unsupported");
          return { ...input, files: [{ path: "src/base.ts", content: Buffer.alloc(0) }] };
        },
        { head, base },
      );
      t.after(() => rm(report.dir, { recursive: true, force: true }));
      const summary = await readFile(join(report.dir, "report.json"), "utf8");
      assert.deepEqual(JSON.parse(summary), JSON.parse(JSON.stringify(report)));
      assert.doesNotMatch(summary + events.join(" "), /secret-marker|untrusted/);
      assert.equal(
        report.status,
        mode === "unavailable" ? "fail" : ["pass", "fail"].includes(mode) ? mode : "inconclusive",
      );
      if (mode === "orphan") assert.ok(events.includes("snapshot:purge"));
      assert.equal(report.cleanup, !["access", "lost", "cleanup", "orphan"].includes(mode));
      if (mode === "unavailable") assert.match(report.next, /No base comparison/);
      assert.equal(new Set(names).size, names.length);
      for (const [i, stage] of ["qa_snapshot", "qa_head", "qa_base"]
        .slice(0, names.length)
        .entries()) {
        const marker = JSON.parse(await readFile(join(report.dir, `${stage}.json`), "utf8"));
        assert.equal(marker.name, names[i]);
        assert.equal(marker.name, `jv-${marker.id.replaceAll("-", "")}`);
      }
      const ledger = await db.query(
        "SELECT stage,outcome,cpu_ms,memory_mb_ms,sandbox_ms,estimated_usd FROM telemetry.attempts WHERE xmin=pg_current_xact_id()::text::xid ORDER BY recorded_at,stage",
      );
      const replay = ["build", "fail", "unsafe"].includes(mode);
      assert.equal(ledger.rowCount, mode === "access" || mode === "orphan" ? 1 : replay ? 3 : 2);
      const snapshot = ledger.rows.find((r) => r.stage === "qa_snapshot");
      assert.equal(
        snapshot.outcome,
        mode === "access" || mode === "orphan" ? "failed" : "succeeded",
      );
      assert.equal(names.length, ledger.rowCount);
      if (mode === "access" || mode === "orphan") return;
      if (mode === "lost") {
        assert.equal(events.at(-1), "snapshot:expire");
        assert.equal(ledger.rows.find((r) => r.stage === "qa_head").outcome, "failed");
        return;
      }
      assert.equal(snapshot.cpu_ms, "100");
      assert.equal(snapshot.memory_mb_ms, "1638400");
      assert.equal(snapshot.sandbox_ms, "200");
      assert.equal(snapshot.estimated_usd, null);
      assert.equal(events.at(-1), "snapshot:expire");
      assert.equal(events.filter((e) => e.endsWith(":delete")).length, ledger.rowCount);
      assert.ok(events.includes("snapshot:upload:landing/package.json"));
      assert.ok(events.some((e) => e.startsWith("snapshot:npm ci --ignore-scripts")));
      assert.ok(events.includes('head:create:"deny-all":0'));
      assert.ok(events.includes("head:stop"));
      assert.equal(
        events.some((e) => e.startsWith("head:upload:landing/src/head.ts")),
        mode !== "unsafe",
      );
      assert.equal(
        events.some((e) => e.startsWith("base:upload:landing/src/base.ts")),
        replay && mode !== "unsafe",
      );
      if (mode === "fail") {
        assert.equal(ledger.rows.find((r) => r.stage === "qa_base").outcome, "succeeded");
        assert.equal(ledger.rows.find((r) => r.stage === "qa_head").outcome, "failed");
      }
      if (mode === "pass") {
        assert.match(summary, /desktop-home.png/);
        assert.match(summary, /mobile-price.png/);
        assert.match(events.join(" "), /CLUB_OFFER_MODE":"fixture/);
      }
    } finally {
      await db.query("ROLLBACK");
      await db.end();
    }
  });
}
