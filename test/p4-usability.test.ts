import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Credentials } from "../src/qa/run.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const target = "a".repeat(40);
const head = "b".repeat(40);
const base = "c".repeat(40);

// Preload this file in the CLI child. Keep argument parsing, .env handling and output real.
if (process.argv[1] === cli) {
  assert.equal(process.permission.has("net"), false);
  assert.equal(process.permission.has("child"), false);
  mock.module("../src/db.ts", {
    exports: {
      connect: (_config: unknown, role: string) => {
        assert.equal(role, "app");
        return { end() {} };
      },
      transaction: assert.fail,
    },
  });
  mock.module("../src/index/commands.ts", {
    exports: {
      prepare: (command: string, args: string[]) => () => {
        assert.equal(command, "flows");
        assert.deepEqual(args, [process.argv.includes("--live") ? target : "origin/main", head]);
        return {
          target,
          base,
          head,
          selected: ["F01", "F02", "F03"].map((id) => ({ id, smoke: true, missingAnchors: [] })),
          smoke: { viewports: [] },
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
        files: [],
        dependencies: [{ path: "package.json" }],
        lockDigest: "fixture",
      }),
    },
  });
  mock.module("../src/qa/sandbox.ts", {
    exports: { agentBrowser: "fixture", image: "fixture", playwright: "fixture" },
  });
  mock.module("../src/qa/run.ts", {
    exports: {
      runLive: (
        { credentials }: { credentials: Credentials },
        pr: number,
        sha: string,
        mergeBase: string,
      ) => {
        assert.deepEqual(credentials, {
          token: "fixture-file",
          teamId: "fixture-team",
          projectId: "fixture-project",
        });
        return { status: "pass", pr, sha, mergeBase };
      },
    },
  });
} else {
  test("qa CLI recovers from invalid revisions, PR and missing local credentials using the preflight pins", (t) => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "sentinela-qa-cli-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const env = join(cwd, ".env");
    const config = `SENTINELA_ADMIN_PASSWORD=${"1".repeat(64)}\nSENTINELA_APP_PASSWORD=${"2".repeat(64)}\n`;
    function run(args: string[], error?: RegExp) {
      const result = spawnSync(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${cwd}`,
          `--allow-fs-read=${import.meta.filename}`,
          ...["src", "node_modules", "package.json"].map(
            (path) => `--allow-fs-read=${join(import.meta.dirname, "..", path)}`,
          ),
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
          env: { HOME: cwd, VERCEL_TOKEN: "fixture-shell" },
        },
      );
      assert.ifError(result.error);
      assert.doesNotMatch(
        result.stdout + result.stderr,
        /fixture-(shell|file|team|project|private)|\n\s+at /,
      );
      assert.equal(result.status, error ? 1 : 0, result.stderr);
      if (error) {
        assert.equal(result.stdout, "");
        assert.match(result.stderr, error);
      } else return JSON.parse(result.stdout);
    }

    run(["fixture-private", head], /Invalid TARGET_SHA.*npm run qa/);
    run(["origin/main", head.slice(0, 7)], /Invalid HEAD_SHA.*40-character lowercase/);
    run(["origin/main", head], /SENTINELA_ADMIN_PASSWORD.*npm run setup/);
    writeFileSync(env, config);
    const plan = run(["origin/main", head]);
    assert.equal(plan.status, "preflight only, not run");
    assert.deepEqual(plan.registryInputs, ["package.json"]);
    assert.equal(plan.planCommand, `npm run flows -- ${target} ${head}`);
    assert.ok(plan.next.includes(`npm run qa -- ${target} ${head} --live PR_NUMBER`));
    assert.deepEqual([plan.target, plan.head, plan.base], [target, head, base]);

    run(["origin/main", head, "--live", "42"], /pinned TARGET_SHA.*preflight without --live/);
    const live = [plan.target, plan.head, "--live"];
    for (const suffix of [[], ["0"], ["2147483648"], ["42", "fixture-private"]]) {
      run([...live, ...suffix], /positive PR_NUMBER.*npm run qa/);
    }
    const corrected = [...live, "42"];
    run(corrected, /VERCEL_TOKEN.*local \.env/);
    writeFileSync(
      env,
      config +
        "VERCEL_TOKEN=fixture-file\nVERCEL_ORG_ID=fixture-team\nVERCEL_PROJECT_ID=fixture-project\n",
    );
    assert.deepEqual(run(corrected), { status: "pass", pr: 42, sha: head, mergeBase: base });
  });
}
