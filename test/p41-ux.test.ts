import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { provider } from "./qa-provider.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const target = "a".repeat(40);
const head = "b".repeat(40);
const base = "c".repeat(40);
const registry = ["package.json", "package-lock.json", "scripts/domutils-compat/package.json"];
const smoke = ["F01", "F02", "F03"];
const viewports = [
  [1440, 900],
  [390, 844],
];

// Preload only in a permission-restricted child. Keep the CLI, bootstrap, evidence and recovery real.
if (process.argv[1] === cli) {
  assert.equal(process.permission.has("net"), false);
  assert.equal(process.permission.has("child"), false);
  const mode = process.env.MODE;
  const synthetic = provider(mode);
  async function create(options: Parameters<typeof synthetic.create>[0]) {
    const box = await synthetic.create(options);
    const vm = box.currentSession();
    const run = vm.runCommand;
    vm.runCommand = async (command) => {
      const result = await run(command);
      const { cmd, args } = command;
      if (mode === "install" && cmd === "npm" && args.includes("--prefix")) {
        // Don't return until the operator has actually received progress on stderr.
        await once(process.stdin, "data");
      }
      if (
        (mode === "project" && args[1]?.includes("mkdirSync")) ||
        (mode === "chromium" && args.includes("--only-shell")) ||
        (mode === "shell" && args[1]?.includes("globSync")) ||
        (mode === "ci" && args[0] === "ci")
      ) {
        return {
          wait: async () => ({
            exitCode: mode === "ci" ? 256 : 42,
            async *logs() {
              yield { stream: "stderr", data: "private-marker".repeat(5000) };
            },
          }),
        };
      }
      return result;
    };
    if (mode === "policy")
      vm.update = async () => {
        throw Error("private-marker");
      };
    return box;
  }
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
      prepare: () => () => ({
        target,
        head,
        base,
        smoke: { viewports },
        selected: [...smoke, "F04"].map((id) => ({
          id,
          smoke: smoke.includes(id),
          missingAnchors: id === "F04" ? ["tests/missing.ts"] : [],
        })),
        changes: [{ unavailable: true }],
        excludedChanges: 2,
        unmapped: ["private-marker"],
        next: "Check missing anchors.",
      }),
    },
  });
  mock.module("../src/qa/inputs.ts", {
    exports: {
      inputs: () => ({
        dependencies: registry.map((path) => ({ path, content: Buffer.from("private-marker") })),
        files: [
          { path: "scripts/domutils-compat/index.js", content: Buffer.from("private-marker") },
        ],
        lockDigest: "fixture-pin",
      }),
    },
  });
} else {
  async function qa(t: TestContext, mode: string, expectedExit: number) {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "qa-ux-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, "scripts"));
    writeFileSync(join(cwd, "scripts/qa-driver.mjs"), "private-marker");
    if (mode !== "absent" && mode !== "preflight") {
      writeFileSync(
        join(cwd, ".env"),
        "VERCEL_TOKEN=private-marker\nVERCEL_ORG_ID=private-marker\nVERCEL_PROJECT_ID=private-marker\n",
      );
    }
    const child = spawn(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${cwd}`,
        `--allow-fs-write=${cwd}`,
        ...[
          "src",
          "node_modules",
          "package.json",
          "test/p41-ux.test.ts",
          "test/qa-provider.ts",
        ].map((path) => `--allow-fs-read=${join(import.meta.dirname, "..", path)}`),
        "--experimental-test-module-mocks",
        "--import",
        import.meta.url,
        cli,
        "qa",
        target,
        head,
        ...(mode === "preflight" ? [] : ["--live", "70"]),
      ],
      {
        cwd,
        timeout: 30000,
        // SIGTERM is intercepted for cleanup; a missing progress line must not hang the test.
        killSignal: "SIGKILL",
        env: {
          MODE: mode,
          HOME: cwd,
          TMPDIR: cwd,
          SENTINELA_ADMIN_PASSWORD: "1".repeat(64),
          SENTINELA_APP_PASSWORD: "2".repeat(64),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    let pending: boolean | undefined;
    child.stdout.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      stderr += data;
      if (
        mode === "install" &&
        pending === undefined &&
        stderr.includes("qa_snapshot: playwright-install…")
      ) {
        const dir = stderr.match(/Private QA evidence: (.+)/)?.[1];
        pending =
          !!dir &&
          !stdout &&
          existsSync(join(dir, "qa_snapshot.json")) &&
          !existsSync(join(dir, "report.json"));
        child.stdin.end("continue");
      }
    });
    const [exit] = await once(child, "close");
    assert.ok(Buffer.byteLength(stdout + stderr) < 16384);
    assert.doesNotMatch(
      stdout + stderr,
      /private-marker|secret-marker|[12]{64}|\n\s+at |idealTree|--prefix/,
    );
    assert.equal(exit, expectedExit, stderr);
    if (mode === "absent") {
      assert.equal(stdout, "");
      assert.match(stderr, /Cannot read \.env.*npm run setup/);
      assert.doesNotMatch(stderr, /qa_snapshot/);
      return;
    }
    const report = JSON.parse(stdout);
    if (mode === "install") assert.equal(pending, true);
    if (mode === "preflight") assert.doesNotMatch(stderr, /Private QA evidence|qa_snapshot/);
    else {
      assert.deepEqual(JSON.parse(readFileSync(join(report.dir, "report.json"), "utf8")), report);
      assert.match(report.snapshotName, /^jv-[a-f0-9]{32}$/);
      if (report.stoppedAt) {
        assert.ok(stderr.includes(`qa_snapshot: ${report.stoppedAt}…`));
        assert.doesNotMatch(stderr, /qa_head:|qa_base:/);
      }
    }
    return report;
  }

  test("qa missing local credentials stops before provisioning", async (t) => {
    await qa(t, "absent", 1);
  });
  test("qa preflight separates registry from offline inputs, shows scope and asks for approval", async (t) => {
    const plan = await qa(t, "preflight", 0);
    assert.equal(plan.status, "preflight only, not run");
    assert.deepEqual(plan.registryInputs, registry);
    assert.equal(plan.files, 1);
    assert.deepEqual([plan.target, plan.head, plan.base], [target, head, base]);
    assert.deepEqual(
      [plan.image, plan.agentBrowser, plan.playwright, plan.lock],
      ["vercel/sandbox/node:al-26", "0.45.1", "1.65.1", "fixture-pin"],
    );
    assert.deepEqual(
      plan.flows.map(({ id }: { id: string }) => id),
      smoke,
    );
    assert.deepEqual(plan.viewports, viewports);
    assert.deepEqual(plan.notRun, ["F04"]);
    assert.deepEqual(plan.coverage, {
      advice: "Check missing anchors.",
      excludedChanges: 2,
      unmappedCount: 1,
      unavailableCount: 1,
      gaps: [{ id: "F04", missingAnchors: ["tests/missing.ts"] }],
    });
    assert.equal(plan.planCommand, `npm run flows -- ${target} ${head}`);
    assert.ok(
      plan.next.includes(
        `After approval to upload head and merge base ${base} and incur Vercel charges`,
      ),
    );
    assert.ok(plan.next.endsWith(`npm run qa -- ${target} ${head} --live PR_NUMBER`));
  });
  for (const [mode, step, code, help] of [
    ["project", "playwright-project", 42, /fresh tools directory/],
    ["install", "playwright-install", 1, /writable npm project.*registry/],
    ["chromium", "playwright-chromium", 42, /browser download.*disk space/],
    ["shell", "browser-path", 42, /headless shell.*executable permissions/],
    ["policy", "registry-policy", undefined, /Do not relax isolation/],
    ["collision", "dependency-transfer", 1, /fresh writable landing directory/],
    ["ci", "dependency-install", undefined, /workspace manifests.*lockfile/],
    ["access", "provision", undefined, /unconfirmed.*snapshotName.*charges/],
  ] as const) {
    test(`qa ${step}: bounded diagnosis and recovery without command output`, async (t) => {
      const report = await qa(t, mode, 2);
      assert.equal(report.status, "inconclusive");
      assert.equal(report.cleanup, mode !== "access");
      assert.equal(report.stoppedAt, step);
      assert.deepEqual(Object.keys(report).slice(0, 4), ["status", "cleanup", "next", "stoppedAt"]);
      assert.equal(report.exitCode, code);
      assert.match(report.next, help);
    });
  }
  test("qa synthetic success does not imply release approval", async (t) => {
    const report = await qa(t, "pass", 0);
    assert.equal(report.status, "pass");
    assert.equal(report.cleanup, true);
    assert.equal(report.baseRun.status, "not run");
    assert.match(report.next, /not release approval/);
  });
}
