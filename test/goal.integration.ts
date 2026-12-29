import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { loadConfig } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { buildRevision } from "../src/index/revision.ts";
import { render } from "../src/review/render.ts";
import { type ReviewRequest, ReviewService, repository, saved } from "../src/review/service.ts";
import { landing } from "./landing.ts";
import { provider } from "./qa-provider.ts";
import { reviewWire } from "./review-wire.ts";

test("goal: one bounded plan, paired targeted recording, separate verdict, cache + evidence binding", async (t) => {
  const db = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
  });
  await db.query("BEGIN");
  const { repo, commit } = landing(t);
  const path = "src/pages/index.astro";
  const target = commit({ [path]: "<h2>A</h2>" }),
    head = commit({ [path]: "<h2>Conheça os professores</h2>" });
  for (const sha of [target, head]) await buildRevision(db, repo, sha);
  const service = new ReviewService(db, repo, () => ({
    files: [],
    dependencies: [],
    lockDigest: "a".repeat(64),
  }));
  const model = { live: true as const, key: "fixture", rerun: false };
  const input: ReviewRequest = {
    requestId: randomUUID(),
    origin: "local",
    repository,
    target,
    head,
    modes: ["browser"],
    diffGoal: "Exibir os professores",
    signal: new AbortController().signal,
    policy: { ...model, sandbox: { teamId: "team", token: "sample", projectId: "project" } },
  };
  const bodies: string[] = [];
  const gateway = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    assert.equal(new Headers(init.headers).get("ai-language-model-id"), "openai/gpt-6.3-astra");
    bodies.push(body);
    return reviewWire(
      JSON.stringify(
        body.includes("Design ONE extra")
          ? { route: "/", steps: [{ action: "heading", text: "Conheça os professores" }] }
          : {
              findings: [],
              assessment: {
                verdict: "met",
                reason: "O título está presente em ambas as telas.",
                anchors: [2],
              },
            },
      ),
      { input: 100, cached: 25, output: 10 },
    );
  });
  const sim = provider("pass", (side, device) => {
    const status = side === "base" && device === "mobile" ? "fail" : "pass";
    return { status, steps: [status], video: true, captures: [0, 1] };
  });
  const vm = t.mock.method(Sandbox, "create", sim.create);
  const pre = await service.execute({ ...input, policy: { live: false } });
  assert.match(render(pre, "terminal"), /Exibir os professores/);
  assert.equal(vm.mock.callCount() + gateway.mock.callCount(), 0);
  const out = await service.execute(input);
  assert.ok(
    "qa" in out && out.qa && "reports" in out && out.reports[0] && out.qa.file && out.qa.gallery,
  );
  const dir = dirname(out.qa.file);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = out.reports[0];
  assert.deepEqual(report.assessment?.evidence, [{ path, line: 1, side: "head" }]);
  assert.equal(report.assessment?.verdict, "met");
  assert.equal(report.findings.length, 0);
  assert.equal(out.qa.status, "pass");
  assert.equal(out.qa.attempts.length, 4);
  const value = JSON.parse(readFileSync(out.qa.file, "utf8"));
  assert.deepEqual(value.regression, out.qa.regression);
  assert.ok(value.regression.rows.some((row: { change: string }) => row.change === "improved"));
  assert.equal(value.regression.status, "no-regression-observed");
  const gallery = readFileSync(out.qa.gallery, "utf8");
  for (const [side, sha] of [
    ["head", head],
    ["base", target],
  ])
    for (const device of ["desktop", "mobile"]) {
      for (const suffix of ["goal.webm", "goal-0.png", "goal-1.png"]) {
        const name = `${side}-${sha}/${device}-${suffix}`;
        assert.ok(gallery.includes(name));
        assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
      }
    }
  for (const result of [out, await saved(db, report.id)]) {
    const text = render(result, "terminal");
    assert.match(text, /Objetivo: atingido/);
    assert.match(text, /Tokens: 220 · entrada: 200 \(50 em cache\) · saída: 20/);
    const { usage } = JSON.parse(render(result, "json"));
    assert.equal(usage.sandboxes, 3);
    assert.equal(usage.calls, 2);
    assert.equal(usage.pricing, "estimate");
    assert.equal(usage.gatewayUsd, 0.00202);
    assert.ok(usage.usd.min > usage.gatewayUsd);
    assert.match(text, /\| Extra 1 +\| mobile +\| falhou +\| passou +\| Melhorou/);
    assert.match(text, /Galeria privada/);
  }
  const cached = await service.execute(input);
  assert.ok("reports" in cached && cached.reports[0]?.reused);
  const cachedUsage = JSON.parse(render(cached, "json")).usage;
  assert.equal(cachedUsage.includesReused, true);
  assert.equal(cachedUsage.tokens.total, 220);
  assert.deepEqual(cachedUsage.usd, JSON.parse(render(out, "json")).usage.usd);
  const supplied = { ...input, policy: model, evidence: { value } };
  const reused = await service.execute(supplied);
  assert.ok("reports" in reused && reused.reports[0]?.id === report.id);
  await assert.rejects(service.execute({ ...supplied, diffGoal: "Outro objetivo" }), /Invalid/);
  for (const mutate of [
    (copy: typeof value) => {
      copy.headRun.extra[0].video = false;
    },
    (copy: typeof value) => {
      copy.headRun.extra[1].captures = [1];
    },
    (copy: typeof value) => {
      copy.baseRun = { status: "not run", reason: "No unexpected result" };
    },
    (copy: typeof value) => {
      copy.planning.plan.steps[0].action = "eval";
    },
    (copy: typeof value) => {
      copy.planning.attempt = copy.headRun.attempt;
    },
  ]) {
    const copy = structuredClone(value);
    mutate(copy);
    await assert.rejects(service.execute({ ...supplied, evidence: { value: copy } }), /Invalid/);
  }
  assert.equal(vm.mock.callCount(), 3);
  assert.equal(gateway.mock.callCount(), 2);
  assert.ok(bodies.every((b) => b.includes("Exibir os professores")));
  assert.match(bodies[1] ?? "", /improved/);
  assert.doesNotMatch(bodies.join(""), /\.webm|\.png|sentinela-qa-|index\.html|qa_snapshot/);
  assert.doesNotMatch(sim.events.join(""), /Exibir os professores/);
  const diff = await service.execute({ ...input, policy: model, modes: ["diff"] });
  assert.ok("reports" in diff && diff.reports[0]?.assessment?.verdict === "met");
  const next = await service.execute({
    ...input,
    diffGoal: "Trocar os títulos",
    policy: model,
    modes: ["diff"],
  });
  assert.ok("reports" in next && next.reports[0]?.id !== diff.reports[0]?.id);
  assert.equal(gateway.mock.callCount(), 4);
  // Imported presentation fields are not evidence. Flip just the mobile pair
  // and ensure neither the old matrix nor an optimistic model can hide it.
  const inverted = structuredClone(value);
  [inverted.headRun.extra[1], inverted.baseRun.extra[1]] = [
    inverted.baseRun.extra[1],
    inverted.headRun.extra[1],
  ];
  const conflict = await service.execute({ ...supplied, evidence: { value: inverted } });
  assert.ok("reports" in conflict && "qa" in conflict && conflict.qa);
  assert.equal(conflict.qa.regression?.suspected, 1);
  assert.equal(conflict.reports[0]?.assessment?.verdict, "inconclusive");
  for (const format of ["terminal", "actions", "markdown"] as const) {
    const text = render(conflict, format);
    assert.match(text, /Possíveis regressões: 1/);
    assert.match(
      text,
      /\| Extra 1 +\| desktop +\| passou +\| passou +\| Estável +\|\n\| Extra 1 +\| mobile +\| passou +\| falhou +\| Possível regressão/,
    );
    assert.match(text, /Extra 1 · Título: Conheça os professores/);
  }
  assert.equal(vm.mock.callCount(), 3);
});
