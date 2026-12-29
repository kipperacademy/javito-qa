import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { buildRevision } from "../src/index/revision.ts";
import { material, prepareMaterial } from "../src/review/material.ts";
import { prepareSandbox } from "../src/review/qa.ts";
import { run } from "../src/review/run.ts";
import { landing } from "./landing.ts";
import { reviewWire } from "./review-wire.ts";

test("legacy review keeps contact changes and scopes checkout QA to the pinned contract", async (t) => {
  const db = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
  });
  await db.query("BEGIN");
  const { repo, commit, put } = landing(t);
  const offer = "src/modules/landing/club-offer.ts";
  const seo = "tests/seo/e2e/llms.spec.ts";
  const support = "src/modules/landing/support.ts";
  const target = commit({
    "src/modules/landing/maintenance.ts": `export const academyCheckoutUrl = \`\${academyOrigin}/entrar\`;`,
    "src/pages/index.astro": "<main>Home</main>",
    "src/modules/skills/example.ts": "export const available = true;",
  });
  const head = commit({
    "src/modules/skills/example.ts": null,
    "src/pages/empresas.astro":
      "<main>Prefere e-mail?\n<a href='mailto:help@example.org'>Contato</a></main>",
    "src/pages/llms.txt.ts": "export const text = `Contato\n[E-mail](mailto:help@example.org)`;",
    [support]: "export const email = 'help@example.org';\nconst token = 'secret-marker';",
    "scripts/ci/smoke.ts": "export const enabled = true;",
    [seo]: "test('llms links', () => {});",
    ...Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`src/extra${i}.ts`, `export const n=${i};`]),
    ),
  });
  const modern = commit({ [offer]: "export const active = true;" });
  put(offer, null);
  for (const sha of [target, head, modern]) await buildRevision(db, repo, sha);
  const selection = {
    requestId: randomUUID(),
    repository: "fixture",
    target,
    head,
    modes: ["browser" as const],
  };
  const prepared = await prepareMaterial(db, selection, repo);
  const { plan } = prepared;
  assert.ok(plan);
  assert.equal(plan.scenario, "legacy-entry");
  assert.equal(plan.baseScenario, plan.scenario);
  assert.ok(plan.inactive.includes("F11"));
  // A feature deleted on the branch remains an affected flow.
  assert.ok(plan.selected.some((f) => f.id === "F16" && f.matched));
  assert.ok(plan.changes.find((c) => c.path === seo)?.direct.includes("F23"));
  assert.ok(plan.changes.find((c) => c.path === "scripts/ci/smoke.ts")?.direct.includes("F23"));
  const [job] = prepared.jobs();
  assert.ok(job);
  assert.equal(job.scope.coverage.omittedFiles, 0);
  assert.equal(job.scope.coverage.unqueriedPaths, 0);
  assert.ok((job.scope.coverage.queries ?? 0) > 8);
  const local = JSON.stringify(job.input.lines);
  assert.match(local, /Prefere e-mail\?/);
  assert.match(local, /\[E-mail\]\(mailto:help@example.org\)/);
  assert.doesNotMatch(local, /secret-marker/);
  const [pr] = await material(db, { pr: 10, target, head, modes: ["diff"] }, repo);
  assert.ok(pr);
  assert.doesNotMatch(JSON.stringify(pr.input), /help@example.org|secret-marker/);

  const bundle = () => ({ files: [], dependencies: [], lockDigest: "a".repeat(64) });
  assert.ok(prepareSandbox(repo, selection, plan, bundle).replay);
  const changed = { ...selection, head: modern };
  const next = await prepareMaterial(db, changed, repo);
  assert.ok(next.plan);
  assert.equal(next.plan.scenario, "club-offer");
  assert.equal(prepareSandbox(repo, changed, next.plan, bundle).replay, undefined);

  const wire = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    assert.match(body, /help@example.org/);
    assert.doesNotMatch(body, /secret-marker/);
    return reviewWire(
      body.includes("Independently try")
        ? '{"keep":[1]}'
        : JSON.stringify({
            findings: [
              {
                anchor: 1,
                severity: "medium",
                trigger: "Ao abrir o contato",
                impact: "O link não funciona.",
                evidence: "O destino é help@example.org.",
                remedy: "Corrija o endereço.",
              },
            ],
          }),
    );
  });
  const result = await run(db, job, {
    key: "synthetic",
    rerun: true,
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(result.status, "reviewed");
  assert.match(result.findings[0]?.evidence ?? "", /help@example.org/);
  assert.equal(wire.mock.callCount(), 2);
});
