import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { loadConfig, SetupError } from "../src/config.ts";
import { connect } from "../src/db.ts";
import { revision } from "../src/index/revision.ts";
import { render } from "../src/review/render.ts";
import { type ReviewRequest, ReviewService, repository, saved } from "../src/review/service.ts";
import { landing } from "./landing.ts";
import { provider } from "./qa-provider.ts";
import { reviewWire } from "./review-wire.ts";

const credentials = { token: "mock-token", teamId: "fixture", projectId: "fixture" };
const model = { live: true as const, key: "fixture", rerun: false };
const policy = { ...model, sandbox: credentials };
const bundle = () => ({
  files: [{ path: "src/source.ts", content: Buffer.from("mock-source") }],
  dependencies: [{ path: "package.json", content: Buffer.from("{}") }],
  lockDigest: "a".repeat(64),
});

test("local context indexes the merge base, not the target tip; diff and PR requests never auto-index", async (t) => {
  const db = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
  });
  await db.query("BEGIN");
  const { repo, git, commit } = landing(t);
  const path = "src/feature.ts";
  const base = commit({
    [path]: "export const value=0;",
    "src/shared.ts": `export const marker="${randomUUID()}";`,
  });
  const target = commit({ "src/main-only.ts": "export const onlyMain=true;" });
  git("switch", "-qc", "feature", base);
  const head = commit({ [path]: "export const value=1;" });
  const service = new ReviewService(db, repo, bundle);
  const input = {
    requestId: randomUUID(),
    repository,
    target,
    head,
    signal: new AbortController().signal,
    policy: { live: false },
  } as const;
  const local = { ...input, origin: "local" as const };
  const indexed = async (sha: string) =>
    (await db.query('SELECT 1 FROM "index".revisions WHERE revision=$1', [revision(sha)]))
      .rowCount === 1;
  const wire = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected provider call");
  });
  await service.execute({ ...local, modes: ["diff"] });
  await assert.rejects(
    service.execute({ ...input, origin: "pr", pr: 7, modes: ["context"] }),
    /not indexed/,
  );
  assert.equal(await indexed(base), false);
  assert.equal(await indexed(head), false);
  const result = await service.execute({ ...local, modes: ["context"] });
  assert.ok("scopes" in result && result.scopes[0]?.coverage.citations?.length);
  assert.equal(await indexed(base), true);
  assert.equal(await indexed(head), true);
  assert.equal(await indexed(target), false);
  const next = commit({ [path]: "export const value=2;" });
  const blobs = t.mock.method(repo, "blobs");
  await service.execute({ ...local, head: next, modes: ["context"] });
  assert.equal(await indexed(next), true);
  const unchanged = git("rev-parse", `${next}:src/shared.ts`);
  assert.ok(!blobs.mock.calls.some((c) => c.arguments[0].includes(unchanged)));
  const broken = commit({ [path]: "export const value=3;" });
  assert.ok(blobs.mock.callCount());
  // Patch reads have a separate byte limit; fail only inside the index transaction.
  blobs.mock.restore();
  const read = repo.blobs.bind(repo);
  const brokenRead = t.mock.method(repo, "blobs", (ids: string[], limit?: number) => {
    if (limit === undefined) throw new SetupError("Cannot read fixture.");
    return read(ids, limit);
  });
  await assert.rejects(
    service.execute({ ...local, head: broken, policy: model, modes: ["context"] }),
    /Cannot read fixture/,
  );
  brokenRead.mock.restore();
  assert.equal(await indexed(broken), false);
  await service.execute({ ...local, head: broken, modes: ["context"] });
  assert.equal(wire.mock.callCount(), 0);
  assert.equal(db.getTransactionStatus(), "T");
});

test("committed local review: no paid preflight, two independent reservations, reuse and recovery", async (t) => {
  const db = await connect(loadConfig(), "app");
  const other = await connect(loadConfig(), "app");
  t.after(async () => {
    await db.query("ROLLBACK");
    await db.end();
    await other.end();
  });
  await db.query("BEGIN");
  const { repo, commit, put } = landing(t);
  const path = "src/modules/analytics/shared-preference.ts";
  const target = commit({ [path]: "export const enabled=false;" });
  const head = commit({
    [path]: "export const enabled=true;",
    "src/other.ts": "export const x=1;",
  });
  put(path, "dirty-marker");
  const service = new ReviewService(db, repo, bundle);
  const controller = new AbortController();
  const input: ReviewRequest = {
    requestId: randomUUID(),
    origin: "local",
    repository,
    target,
    head,
    modes: ["browser"],
    signal: controller.signal,
    policy,
  };
  let sim = provider();
  const vm = t.mock.method(Sandbox, "create", async (options: Parameters<typeof sim.create>[0]) =>
    sim.create(options),
  );
  let fail = false;
  const bodies: string[] = [];
  const wire = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    bodies.push(body);
    if (body.includes("Design ONE extra")) return reviewWire('{"route":"/","steps":[]}');
    return reviewWire(
      fail
        ? "invalid"
        : body.includes("Independently try")
          ? '{"keep":[1]}'
          : JSON.stringify({
              findings: [
                {
                  severity: "high",
                  anchor: 2,
                  trigger: "Na primeira visita",
                  impact: "Rastreia antes do aceite.",
                  evidence: "A preferência começa ativa.",
                  remedy: "Inicie com falso.",
                },
              ],
            }),
    );
  });
  const reads = t.mock.method(repo, "blobs");
  const indexReads = () => reads.mock.calls.filter((c) => c.arguments[1] === undefined).length;
  const pre = await service.execute({ ...input, policy: { live: false } });
  assert.ok("scopes" in pre && "qa" in pre && pre.qa && "qaKey" in pre.qa);
  assert.equal(pre.scopes[0]?.fingerprint, undefined);
  assert.equal(indexReads(), 2);
  assert.equal(db.getTransactionStatus(), "T");
  const key = pre.qa.qaKey;
  const oversized = new ReviewService(db, repo, (git, sha) => {
    if (sha === target) git.binaryBlobs(Array(5001).fill("a".repeat(40)));
    return bundle();
  });
  const limited = await oversized.execute({ ...input, policy: { live: false } });
  assert.ok("qa" in limited && limited.qa && !limited.qa.transfer.base);
  assert.equal(indexReads(), 2);
  await other.query("SELECT pg_advisory_lock(hashtextextended($1,7137255))", [key]);
  await assert.rejects(service.execute(input), /busy/);
  await other.query("SELECT pg_advisory_unlock(hashtextextended($1,7137255))", [key]);
  await assert.rejects(service.execute({ ...input, policy: model }), /exactly one/);
  await assert.rejects(service.execute({ ...input, evidence: { value: {} } }), /exactly one/);
  const empty = await service.execute({ ...input, head: target });
  assert.equal(empty.status, "incomplete");
  assert.equal(vm.mock.callCount() + wire.mock.callCount(), 0);
  for (const mode of ["diff", "context"] as const) {
    const result = await service.execute({ ...input, modes: [mode], policy: model });
    assert.ok("reports" in result && result.reports[0]?.findings.length === 1);
    assert.equal(vm.mock.callCount(), 0);
  }
  const review = async (request: ReviewRequest) => {
    const output = await service.execute(request);
    assert.ok("reports" in output && output.reports[0] && "qa" in output);
    const report = output.reports[0];
    if (output.qa.file) {
      const folder = dirname(output.qa.file);
      t.after(() => rmSync(folder, { recursive: true, force: true }));
    }
    return { output, report, qa: output.qa };
  };
  const first = await review(input);
  assert.equal(first.output.status, "partial");
  assert.equal(first.qa.status, "pass");
  assert.ok(first.qa.notRun.length);
  assert.equal(first.qa.replay, "pass");
  assert.equal(first.qa.regression?.status, "no-regression-observed");
  assert.equal(first.qa.attempts.length, 4);
  assert.equal(vm.mock.callCount(), 3);
  assert.match(
    render(first.output, "actions"),
    /- \[ \] Alta .*shared-preference.ts:1 \(head\)\n +Inicie com falso\./,
  );
  assert.match(
    render(first.output, "terminal"),
    /\| Início +\| desktop \+ mobile +\| passou +\| passou +\| Estável/,
  );
  const shown = await saved(db, first.report.id);
  assert.match(render(shown, "markdown"), /Gatilho: Na primeira visita/);
  assert.equal(JSON.parse(render(shown, "json")).reports[0].id, first.report.id);
  assert.ok(first.qa.file);
  const value = JSON.parse(readFileSync(first.qa.file, "utf8"));
  for (const patch of [
    { tools: { ...value.tools, driver: "f".repeat(64) } },
    { transfer: { ...value.transfer, head: { ...value.transfer.head, digest: "0".repeat(64) } } },
    { policy: "unapproved" },
    { scenario: "legacy-entry" },
    { baseScenario: "legacy-entry" },
    { pr: 42 },
    { qaKey: "b".repeat(64) },
    { head: target },
    { repository: "other" },
  ]) {
    await assert.rejects(
      service.execute({ ...input, policy: model, evidence: { value: { ...value, ...patch } } }),
      /Invalid/,
    );
  }
  const next = await review({ ...input, requestId: randomUUID() });
  assert.equal(next.report.id, first.report.id);
  assert.equal(next.report.reused, true);
  assert.equal(next.qa.id, first.qa.id);
  const supplied = { ...input, policy: model, evidence: { value } };
  assert.equal((await review(supplied)).report.id, first.report.id);
  assert.equal(wire.mock.callCount(), 7);
  fail = true;
  const retry = { ...supplied, policy: { ...model, rerun: true } };
  const failed = await review(retry);
  assert.equal(failed.report.status, "failed");
  assert.equal(failed.report.failure, "json");
  assert.match(render(failed.output, "terminal"), /Invalid model JSON/);
  assert.equal((await review(input)).report.id, failed.report.id);
  fail = false;
  assert.equal((await review(retry)).report.status, "reviewed");
  assert.equal(vm.mock.callCount(), 3);
  const fresh = { ...input, policy: { ...policy, rerun: true } };
  sim = provider("fail");
  const compared = await review(fresh);
  assert.equal(compared.qa.attempts.length, 4);
  assert.equal(compared.qa.status, "suspected");
  assert.equal(compared.qa.replay, "pass");
  const before = wire.mock.callCount();
  sim = provider("cleanup");
  const blocked = await service.execute(fresh);
  assert.ok("qa" in blocked && blocked.qa && "file" in blocked.qa && blocked.qa.file);
  const folder = dirname(blocked.qa.file);
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.equal(blocked.status, "incomplete");
  assert.equal((await service.execute(input)).status, "incomplete");
  assert.equal(vm.mock.callCount(), 8);
  controller.abort();
  assert.equal((await service.execute(fresh)).status, "cancelled");
  assert.equal(wire.mock.callCount(), before + 1);
  assert.equal(vm.mock.callCount(), 8);
  assert.doesNotMatch(
    bodies.join(""),
    /dirty-marker|qa_snapshot|mock-token|report.json|sentinela-qa-|mock-source/,
  );
  assert.match(bodies[5] ?? "", /Chromium only/);
  assert.deepEqual(
    (await db.query("SELECT DISTINCT kind,pr FROM telemetry.runs WHERE head_sha=$1", [head])).rows,
    [{ kind: "local_review", pr: null }],
  );
});
