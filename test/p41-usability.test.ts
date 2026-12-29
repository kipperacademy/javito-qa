import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { provider } from "./qa-provider.ts";

const root = join(import.meta.dirname, "..");
const cli = join(root, "src/cli.ts");
const target = "a".repeat(40);
const head = "b".repeat(40);
const base = "c".repeat(40);
const smoke = ["F01", "F02", "F03"];
const manifests = ["package.json", "package-lock.json", "scripts/domutils-compat/package.json"];

// Preload only in the isolated CLI. Keep runLive, bootstrap, evidence and exit handling real.
if (process.argv[1] === cli) {
  assert.equal(process.permission.has("net"), false);
  assert.equal(process.permission.has("child"), false);
  const mode = process.env.QA_SIMULATION;
  const { create, events } = provider(mode);
  mock.module("@vercel/sandbox", { exports: { Sandbox: { create } } });
  mock.module("../src/db.ts", {
    exports: {
      connect: (_config: unknown, role: string) => {
        assert.equal(role, "app");
        return { query: () => ({ rows: [{ id: "fixture-run" }] }), end() {} };
      },
      transaction: assert.fail,
    },
  });
  mock.module("../src/index/commands.ts", {
    exports: {
      prepare: (command: string, args: string[]) => () => {
        assert.equal(command, "flows");
        assert.deepEqual(args, [target, head]);
        return {
          target,
          head,
          base,
          selected: smoke.map((id) => ({ id, smoke: true, missingAnchors: [] })),
          smoke: { viewports: ["desktop", "mobile"] },
          changes: [],
          unmapped: [],
          next: "Review the plan.",
        };
      },
    },
  });
  mock.module("../src/qa/inputs.ts", {
    exports: {
      inputs: () => ({
        dependencies: manifests.map((path) => ({ path, content: Buffer.from("{}") })),
        files: [],
        lockDigest: "fixture-lock",
      }),
    },
  });
  process.once("exit", () => {
    if (mode === "offline") assert.deepEqual(events, []);
    if (mode === "install") {
      assert.equal(events.filter((event) => event.includes(":create:")).length, 1);
      assert.ok(!events.some((event) => event.includes(":upload:")));
      assert.deepEqual(events.slice(-2), ["snapshot:stop", "snapshot:delete"]);
    }
  });
} else {
  test("qa CLI: correct setup, diagnose Playwright install, repeat preflight and explicitly retry", (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "sentinela-qa-retry-")));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, "scripts"));
    writeFileSync(join(cwd, "scripts/qa-driver.mjs"), "// simulator only");
    const env = join(cwd, ".env");
    const admin = "1".repeat(64);
    const app = "2".repeat(64);
    const config = `SENTINELA_ADMIN_PASSWORD=${admin}\nSENTINELA_APP_PASSWORD=${app}\n`;
    const partial = `${config}VERCEL_TOKEN=fixture-private\nVERCEL_ORG_ID=fixture-private\n`;
    function run(args: string[], expected: RegExp | 0 | 2, mode = "offline") {
      const result = spawnSync(
        process.execPath,
        [
          "--permission",
          `--allow-fs-write=${cwd}`,
          `--allow-fs-read=${cwd}`,
          ...[
            "src",
            "node_modules",
            "package.json",
            "test/qa-provider.ts",
            "test/p41-usability.test.ts",
          ].map((path) => `--allow-fs-read=${join(root, path)}`),
          "--experimental-test-module-mocks",
          "--import",
          import.meta.url,
          cli,
          "qa",
          ...args,
        ],
        {
          cwd,
          encoding: "utf8",
          timeout: 30000,
          env: { HOME: cwd, TMPDIR: cwd, QA_SIMULATION: mode },
        },
      );
      assert.ifError(result.error);
      assert.doesNotMatch(
        result.stderr + result.stdout,
        /fixture-private|secret-marker|\n\s+at |[12]{64}/,
      );
      assert.equal(result.status, expected instanceof RegExp ? 1 : expected, result.stderr);
      if (expected instanceof RegExp) {
        assert.match(result.stderr, expected);
        assert.equal(result.stdout, "");
        return;
      }
      const report = JSON.parse(result.stdout);
      if (mode === "offline") {
        assert.equal(report.status, "preflight only, not run");
        assert.match(report.next, /After approval.*incur Vercel charges/);
      } else {
        assert.match(
          result.stderr,
          /qa_snapshot: playwright-project…[\s\S]*qa_snapshot: playwright-install…/,
        );
        assert.equal(report.cleanup, true);
        assert.equal(dirname(report.dir), cwd);
        assert.deepEqual(JSON.parse(readFileSync(join(report.dir, "report.json"), "utf8")), report);
      }
      return report;
    }

    const pair = [target, head];
    writeFileSync(env, config.replace(app, admin));
    run(pair, /must differ.*Restore the original/);
    writeFileSync(env, partial);
    const plan = run(pair, 0);
    assert.deepEqual(plan.registryInputs, manifests);
    assert.deepEqual(
      plan.flows.map(({ id }: { id: string }) => id),
      smoke,
    );
    assert.ok(plan.next.includes(base));
    const approved = [plan.target, plan.head, "--live", "70"];
    run(approved, /VERCEL_PROJECT_ID.*local \.env/);
    writeFileSync(env, `${partial}VERCEL_PROJECT_ID=fixture-private\n`);
    const failure = run(approved, 2, "install");
    assert.equal(failure.status, "inconclusive");
    assert.equal(failure.stoppedAt, "playwright-install");
    assert.equal(failure.exitCode, 1);
    assert.match(failure.next, /writable npm project.*registry/);
    assert.deepEqual(readdirSync(failure.dir).sort(), ["qa_snapshot.json", "report.json"]);
    const marker = JSON.parse(readFileSync(join(failure.dir, "qa_snapshot.json"), "utf8"));
    assert.deepEqual(marker, {
      name: failure.snapshotName,
      id: failure.snapshotAttempt,
      runId: "fixture-run",
    });

    assert.deepEqual(run(pair, 0), plan);
    const retry = run(approved, 0, "pass");
    assert.notEqual(retry.snapshotAttempt, failure.snapshotAttempt);
    assert.notEqual(retry.dir, failure.dir);
    assert.equal(retry.status, "pass");
    assert.equal(retry.headRun.sha, head);
    assert.equal(retry.baseRun.status, "not run");
    assert.match(retry.next, /not release approval/);
  });
}
