import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const target = "a".repeat(40);
const head = "b".repeat(40);
const base = "c".repeat(40);
const path = "src/cart.ts";
const pins = ["42", target, head];
const progress = "Preparing local shadow review…\n";

// Preload synthetic Git, retrieval and saved rows only in the restricted CLI child.
if (process.argv[1] === cli) {
  assert.equal(process.permission.has("net"), false);
  assert.equal(process.permission.has("child"), false);
  assert.equal(process.permission.has("fs.read", ".env"), false);
  const scenario = process.env.SCENARIO;
  mock.module("../src/config.ts", {
    exports: { SetupError: class extends Error {}, loadConfig: () => ({}) },
  });
  mock.module("../src/index/git.ts", {
    exports: {
      LandingGit: class {
        pin(sha: string) {
          return sha;
        }
        mergeBase() {
          return base;
        }
        changes() {
          return { paths: new Map([[path, "A"]]), excludedPaths: new Set(), excluded: 0 };
        }
        manifest(sha: string) {
          return new Map(sha === head ? [[path, "blob"]] : []);
        }
        blobs() {
          return new Map([["blob", 'checkout("private-marker");\n']]);
        }
      },
    },
  });
  mock.module("../src/index/flows.ts", {
    exports: { planFlows: () => ({ selected: [], unmapped: [] }) },
  });
  mock.module("../src/index/search.ts", {
    exports: {
      search: () => ({ results: [{ path, sha: head, start: 1, end: 1, text: "private-marker" }] }),
    },
  });
  mock.module("../src/db.ts", {
    exports: {
      transaction: assert.fail,
      connect(_config: unknown, role: string) {
        assert.equal(role, "app");
        return {
          query(sql: string, params: string[]) {
            assert.deepEqual(params, [id]);
            assert.match(sql, /^SELECT /);
            if (scenario === "missing") return { rows: [] };
            const pending = scenario === "pending";
            const failed = scenario === "failed";
            const empty = scenario === "unreviewable";
            if (sql.includes("FROM telemetry.attempts")) {
              const attempt = {
                outcome: failed ? "failed" : "succeeded",
                usd: null,
                pricing: "unknown",
              };
              return { rows: pending || empty ? [] : [attempt] };
            }
            assert.match(sql, /FROM review.jobs/);
            const scope =
              scenario === "partial"
                ? { mode: "browser", coverage: { browser: { status: "inconclusive" } } }
                : { mode: "diff", coverage: { changedLines: empty ? 0 : 1 } };
            const result = pending
              ? null
              : {
                  status: failed || empty ? scenario : "reviewed",
                  findings: [],
                  ...(failed && { failure: "rate-limit" }),
                };
            return { rows: [{ scope, result }] };
          },
          end() {},
        };
      },
    },
  });
} else {
  function review(args: string[], exit: 0 | 1 | 2, scenario = "") {
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        ...["src", "node_modules", "package.json", "test/p6-ux.test.ts"].map(
          (file) => `--allow-fs-read=${join(import.meta.dirname, "..", file)}`,
        ),
        "--experimental-test-module-mocks",
        "--disable-warning=ExperimentalWarning",
        "--import",
        import.meta.url,
        cli,
        "review",
        ...args,
      ],
      { env: { SCENARIO: scenario }, encoding: "utf8", timeout: 10000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, exit, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker|\n\s+at |SELECT /);
    if (exit === 1) {
      assert.equal(result.stdout, "");
      return result.stderr;
    }
    if (args[0] === "--help") {
      assert.equal(result.stderr, "");
      return result.stdout;
    }
    assert.equal(result.stderr, args[0] === "show" ? "" : progress);
    return JSON.parse(result.stdout);
  }

  test("review names invalid fields and gives corrected invocation on stderr only", () => {
    const help = review(["--help"], 0);
    assert.match(help, /^Usage: .*show RUN_UUID/);
    assert.match(help, /local preflight only[\s\S]+--live.*charges/);
    for (const [args, expected] of [
      [["show", id, "--live"], /Unexpected argument after RUN_UUID.*read-only/],
      [["0", target, head], /PR_NUMBER: integer 1–2147483647/],
      [["42", "private-marker", head], /TARGET_SHA: 40 lowercase hexadecimal/],
      [["42", target, head.toUpperCase()], /HEAD_SHA: 40 lowercase hexadecimal/],
      [["show", "private-marker"], /RUN_UUID: lowercase UUID/],
      [[...pins, "--rerun"], /--rerun requires --live.*charges/],
    ] as const) {
      const message = review([...args], 1);
      assert.match(message, expected);
      assert.match(
        message,
        /Usage: npm run review -- PR_NUMBER TARGET_SHA HEAD_SHA.*show RUN_UUID/,
      );
    }
    assert.match(review(["show", id], 1, "missing"), /not found.*Check RUN_UUID.*local database/);
    const invalid = review([...pins, "--qa", "private-marker"], 1);
    assert.ok(invalid.startsWith(progress));
    assert.match(
      invalid,
      /--qa FILE input: expected a regular UTF-8 JSON.*128 KiB.*qa --live.*retry/,
    );
  });

  test("review comparison preflight prints pinned scope, not source, findings or approval", () => {
    const preview = review([...pins, "--compare"], 0);
    assert.equal(preview.status, "preflight only, not reviewed");
    assert.match(preview.next, /Only after approval.*transfer and charges.*--live/);
    assert.equal(preview.reports, undefined);
    assert.equal(preview.scopes.length, 2);
    const [diff, context] = preview.scopes;
    assert.deepEqual([diff.mode, context.mode], ["diff", "context"]);
    for (const scope of preview.scopes) {
      assert.deepEqual([scope.pr, scope.target, scope.base, scope.head], [42, target, base, head]);
      assert.equal(scope.coverage.changedLines, 1);
      assert.deepEqual(scope.coverage.includedPaths, [path]);
      assert.match(scope.fingerprint, /^[a-f0-9]{64}$/);
      assert.ok(scope.inputBytes > 0);
    }
    assert.notEqual(diff.fingerprint, context.fingerprint);
    assert.deepEqual(diff.coverage.citations, []);
    assert.deepEqual(context.coverage.citations, [
      { path, sha: head, side: "head", start: 1, end: 1 },
    ]);
  });

  test("review show distinguishes reviewed zero from partial coverage and no eligible lines", () => {
    const zero = review(["show", id], 0, "reviewed");
    assert.equal(zero.status, "reviewed");
    assert.match(
      zero.next,
      /Inspect findings and coverage.*Not release approval.*No GitHub action/,
    );
    assert.deepEqual(zero.reports[0].findings, []);
    assert.equal(zero.comparison[0].findings, 0);
    assert.equal(zero.comparison[0].partialCoverage, false);
    const partial = review(["show", id], 2, "partial");
    assert.equal(partial.status, "partial");
    assert.equal(partial.comparison[0].status, "reviewed");
    assert.equal(partial.comparison[0].partialCoverage, true);
    const empty = review(["show", id], 2, "unreviewable");
    assert.equal(empty.status, "incomplete");
    assert.equal(empty.comparison[0].recordedCalls, 0);
    assert.match(
      empty.next,
      /No eligible changed lines.*Inspect the diff locally.*no model called/,
    );
  });

  test("review show explains incomplete attempts, unknown cost and chargeable recovery", () => {
    const pending = review(["show", id], 2, "pending");
    assert.equal(pending.status, "incomplete");
    assert.equal(pending.comparison[0].status, "pending-or-interrupted");
    assert.match(pending.next, /Wait for active jobs/);
    const failed = review(["show", id], 2, "failed");
    assert.equal(failed.status, "incomplete");
    const [row] = failed.comparison;
    assert.deepEqual(
      [row.id, row.status, row.failure, row.recordedCalls],
      [id, "failed", "rate-limit", 1],
    );
    assert.match(row.recovery, /Wait.*rate limit/);
    assert.match(failed.next, /Check the ledger.*only the failed arm.*--live --rerun.*charges/);
    assert.deepEqual(failed.reports[0].attempts, [
      { outcome: "failed", usd: null, pricing: "unknown" },
    ]);
  });
}
