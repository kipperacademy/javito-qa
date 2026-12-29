import assert from "node:assert/strict";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { Client } from "pg";
import { runLive } from "../src/qa/run.ts";
import { provider } from "./qa-provider.ts";

const manifests = ["package.json", "package-lock.json", "scripts/domutils-compat/package.json"];
const bundle = {
  dependencies: manifests.map((path) => ({ path, content: Buffer.from(`fixture ${path}`) })),
  files: [{ path: "scripts/domutils-compat/index.js", content: Buffer.from("offline-marker") }],
  lockDigest: "fixture",
};

for (const [fault, step] of [
  ["failed Playwright install", "playwright-install"],
  ["extra domain", "registry-policy"],
  ["subnet bypass", "registry-policy"],
  ["failed npm ci", "dependency-install"],
  ["unconfirmed deny-all", "offline-policy"],
] as const) {
  test(`workspace bootstrap stops at ${step} without leaking data: ${fault}`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => {
      throw Error("Unexpected network access");
    });
    const progress = t.mock.method(console, "error", () => {});
    const db = new Client();
    const ledger: unknown[][] = [];
    t.mock.method(db, "query", async (_sql: string, values: unknown[]) => {
      ledger.push(values);
      return { rows: [{ id: "fixture" }] };
    });
    const { create, events } = provider();
    const uploads: unknown[] = [];
    const installs: unknown[] = [];
    let logReads = 0;
    t.mock.method(Sandbox, "create", async (options: Parameters<typeof create>[0]) => {
      const box = await create(options);
      const vm = box.currentSession();
      const update = vm.update.bind(vm);
      vm.update = async (request) => {
        await update(request);
        if (fault === "extra domain")
          vm.networkPolicy = { allow: ["registry.npmjs.org", "extra.invalid"] };
        if (fault === "subnet bypass")
          vm.networkPolicy = {
            allow: ["registry.npmjs.org"],
            subnets: { allow: ["192.0.2.0/24"] },
          };
        if (fault === "unconfirmed deny-all" && request.networkPolicy === "deny-all")
          vm.networkPolicy = { allow: ["registry.npmjs.org"] };
      };
      const write = vm.writeFiles.bind(vm);
      vm.writeFiles = async (files) => {
        uploads.push({ policy: vm.networkPolicy, files });
        await write(files);
      };
      const run = vm.runCommand.bind(vm);
      vm.runCommand = async (command) => {
        const result = await run(command);
        if (command.cmd !== "npm") return result;
        if (command.args[0] === "ci") {
          assert.ok(command.args.includes("--registry=https://registry.npmjs.org/"));
          installs.push({
            policy: vm.networkPolicy,
            ignoreScripts: command.args.includes("--ignore-scripts"),
          });
        }
        const fail =
          (fault === "failed npm ci" && command.args[0] === "ci") ||
          (fault === "failed Playwright install" && command.args.includes("--prefix"));
        return {
          wait: async () => ({
            exitCode: fail ? 17 : 0,
            async *logs() {
              logReads++;
              yield { stream: "stderr", data: "npm-marker" };
            },
          }),
        };
      };
      return box;
    });
    const credentials = { teamId: "team", projectId: "project", token: "credential-marker" };
    const report = await runLive(
      { db, credentials, cancel: new AbortController().signal },
      70,
      "a".repeat(40),
      "b".repeat(40),
      bundle,
      () => bundle,
      {},
    );
    t.after(() => rm(report.dir, { recursive: true, force: true }));
    const saved = await readFile(join(report.dir, "report.json"), "utf8");
    const receipt = await readFile(join(report.dir, "qa_snapshot.json"), "utf8");
    assert.deepEqual((await readdir(report.dir)).sort(), ["qa_snapshot.json", "report.json"]);
    assert.equal(report.status, "inconclusive");
    const summary = JSON.parse(saved);
    assert.equal(summary.stoppedAt, step);
    assert.equal(summary.exitCode, step.endsWith("-install") ? 17 : undefined);
    assert.equal(report.cleanup, true);
    assert.deepEqual(ledger[1]?.slice(2, 4), ["qa_snapshot", "failed"]);
    assert.equal(ledger.length, 2);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(logReads, 0);
    const output = progress.mock.calls.map((call) => call.arguments);
    assert.doesNotMatch(
      JSON.stringify({ saved, receipt, report, ledger, events, output }),
      /-marker/,
    );
    const transferred = step === "dependency-install" || step === "offline-policy";
    const registry = { allow: ["registry.npmjs.org"] };
    const files = bundle.dependencies.map(({ path, content }) => ({
      path: `landing/${path}`,
      content,
    }));
    assert.deepEqual(uploads, transferred ? [{ policy: registry, files }] : []);
    assert.deepEqual(
      events.filter((e) => e.startsWith("snapshot:update:")),
      [
        ...(step === "playwright-install" ? [] : [`snapshot:update:${JSON.stringify(registry)}`]),
        ...(step === "offline-policy" ? ['snapshot:update:"deny-all"'] : []),
      ],
    );
    assert.deepEqual(installs, transferred ? [{ policy: registry, ignoreScripts: true }] : []);
    assert.ok(!events.includes("snapshot:snapshot"));
    assert.deepEqual(events.slice(-2), ["snapshot:stop", "snapshot:delete"]);
  });
}
