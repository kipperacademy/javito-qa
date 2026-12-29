import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { buildRevision } from "../src/index/revision.ts";
import { material } from "../src/review/material.ts";
import { run, show } from "../src/review/run.ts";
import { landing } from "./landing.ts";
import { sample } from "./review-sample.ts";
import { reviewWire } from "./review-wire.ts";

test("pinned three-arm comparison, verified line, accounting, replay and failed retry", async (t) => {
  const db = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
  });
  await db.query("BEGIN");
  const { repo, root, commit, put } = landing(t);
  const path = "src/modules/analytics/shared-preference.ts";
  const base = commit({ [path]: "export const consent=false;\n" });
  const head = commit({
    [path]: "export const consent=true;\n",
    "src/release.ts": 'process.env["VERCEL_PROJECT_ID"] = "prj_fixture";',
    "docs/guide.md": `${"x".repeat(3495)} vck_fixtureKeyXYZ\nnext\n`,
    "src/guide0.ts": "/** `password:` fixture-marker */",
    "src/guide1.ts": "/** <strong>password</strong><span>: fixture-marker</span> */",
    "src/guide2.ts": "/** [password](#setup): fixture-marker */",
    "src/guide3.ts": "/** <strong>password</strong><span>:</span> fixture-marker */",
    "src/guide.ts": "/** **password**: fixture-marker */\nexport const guide = 1;",
    "src/markup.astro": "<p>password: <strong> fixture-marker </strong></p>",
    "src/attribute.astro": '<p>password: <span class="example">fixture-marker</span></p>',
    "src/guide.astro": "<p><strong>password</strong>: fixture-marker</p>",
    "src/guide.css": "/* __API_KEY__: fixture-marker */",
    "docs/emphasis.md": "**password**: fixture-marker",
    "docs/underline.md": "__VERCEL_PROJECT_ID__: prj_fixture",
    "docs/quote.md": 'password: "\n  fixture-marker"',
    "docs/anchor.md": "password: &shared |\n  fixture-marker",
    "docs/deploy.md": 'VERCEL_TOKEN = process.env.DEPLOY_KEY ?? "fixture-marker"',
    "docs/bracket.md": 'process.env["VERCEL_PROJECT_ID"] = "prj_fixture";',
    "docs/settings.md": "password: |\n  fixture-marker\n",
  });
  put(path, "// dirty data");
  for (const sha of [base, head]) await buildRevision(db, repo, sha);
  const pins = { pr: 714902, target: base, base, head };
  const file = join(root, "qa.json");
  writeFileSync(file, JSON.stringify(sample(pins)));
  const changes = t.mock.method(repo, "changes");
  const jobs = await material(db, { ...pins, modes: ["diff", "context", "browser"], file }, repo);
  assert.equal(changes.mock.callCount(), 1);
  const [diff, context, qa] = jobs;
  assert.ok(diff && context && qa);
  assert.equal(diff.input.chunks, undefined);
  assert.ok(context.input.chunks?.length);
  assert.equal(context.input.browser, undefined);
  assert.ok(context.input.chunks?.every((chunk) => chunk.side === "head"));
  assert.equal(qa.input.browser?.status, "pass");
  assert.doesNotMatch(JSON.stringify(jobs), /dirty data|private\/synthetic/);
  const opts = { key: "synthetic", signal: new AbortController().signal, rerun: false };
  let calls = 0;
  const sent: string[] = [];
  const wire = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("ai-language-model-id"), "openai/gpt-6.3-astra");
    sent.push(String(init.body));
    calls++;
    return reviewWire(
      calls % 2
        ? '{"findings":[{"anchor":2,"trigger":"Na primeira visita","severity":"high","evidence":"A preferência começa ativa.","impact":"Rastreia antes do aceite.","remedy":"Inicie com falso."}]}'
        : '{"keep":[1]}',
      { input: 40, cached: 5, output: 7 },
    );
  });
  for (const job of jobs) {
    const report = await run(db, job, opts);
    assert.equal(report.status, "reviewed");
    assert.equal(report.findings[0]?.path, path);
    assert.equal(report.findings[0]?.line, 1);
    assert.equal(report.findings[0]?.side, job.input.lines[1]?.side);
    assert.equal(report.attempts[1].uncachedInput, "35");
    assert.equal(report.attempts[0].usd, null);
    assert.equal((await run(db, job, opts)).reused, true);
    assert.deepEqual((await show(db, report.id)).findings, report.findings);
  }
  assert.equal(calls, 6);
  for (const body of sent) assert.doesNotMatch(body, /fixtureKeyXYZ|fixture-marker|prj_fixture/);
  wire.mock.mockImplementation(async () => reviewWire('{"keep":[]}'));
  const invalid = await run(db, diff, { ...opts, rerun: true });
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.failure, "schema");
  assert.equal(invalid.attempts[0].outcome, "failed");
  assert.deepEqual(invalid.findings, []);
  assert.equal((await run(db, diff, opts)).id, invalid.id);
  wire.mock.mockImplementation(async () => reviewWire('{"findings":[]}'));
  const empty = await run(db, diff, { ...opts, rerun: true });
  assert.equal(empty.status, "reviewed");
  assert.equal(empty.attempts.length, 1);
  assert.deepEqual(empty.findings, []);
  assert.equal(wire.mock.callCount(), 8);

  // Unsafe discovery prose must not reach verification or a persisted report.
  for (const evidence of [
    "**password**: fixture-marker",
    "`password:` fixture-marker",
    "<strong>password</strong><span>: fixture-marker</span>",
    "[password](#setup): fixture-marker",
    "<strong>password</strong><span>:</span> fixture-marker",
  ]) {
    const unsafe = await run(db, diff, {
      ...opts,
      rerun: true,
      send: async () => ({
        text: JSON.stringify({
          findings: [
            {
              anchor: 1,
              severity: "high",
              trigger: "Na primeira visita",
              evidence,
              impact: "A compra falha.",
              remedy: "Corrija o valor.",
            },
          ],
        }),
        usage: { model: "fixture" },
      }),
    });
    assert.equal(unsafe.attempts.length, 1);
    assert.equal(unsafe.status, "failed");
    assert.doesNotMatch(JSON.stringify(await show(db, unsafe.id)), /fixture-marker/);
  }

  // Lose the connection after the reservation, both on telemetry and unlock.
  await assert.rejects(
    run(db, diff, {
      ...opts,
      rerun: true,
      send: async () => {
        t.mock.method(db, "query", async () => {
          throw Error("database unavailable");
        });
        return { text: '{"findings":[]}', usage: { model: "fixture" } };
      },
    }),
    /Charges may apply.+review -- show [a-f0-9-]+/,
  );
  t.mock.restoreAll();
});
