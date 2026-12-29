import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

if (process.argv[1] === cli) {
  // Preload an empty history in the child. Keep CLI validation, scoring and reporting real.
  mock.module("../src/config.ts", {
    exports: { SetupError: class extends Error {}, loadConfig: () => ({}) },
  });
  mock.module("../src/db.ts", {
    exports: {
      connect: (_config: unknown, role: string) => {
        assert.notEqual(process.argv[3], "score");
        assert.equal(role, process.argv[3] === "accept" ? "admin" : "app");
        return {
          query(sql: string) {
            if (sql.includes("INSERT INTO telemetry.runs")) return { rows: [{ id }] };
            if (sql.includes("AS first")) return { rows: [{ first: id, accepted: null }] };
            return { rows: [] };
          },
          end() {},
        };
      },
      transaction: (_db: unknown, action: () => Promise<unknown>) => action(),
    },
  });
} else {
  const fixture = JSON.parse(readFileSync("test/fixtures/martian.json", "utf8"));
  const full = { ...fixture, origin: "internal", mode: "full" };
  const check = {
    id: "boundary",
    kind: "behavioral",
    original: "fail",
    human: "pass",
    candidate: null,
  };
  function crab(review: string[], checks: unknown[]) {
    return {
      ...full,
      suite: "crab",
      cases: [{ id: "shipping", revision: "a".repeat(40), review, checks }],
    };
  }

  function run(t: TestContext, exit: 0 | 1 | 2, args: string[], input?: unknown) {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "evaluation-ux-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    if (input !== undefined) writeFileSync(join(cwd, "run.json"), JSON.stringify(input));
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${cwd}`,
        ...["src", "node_modules", "package.json", "test/p5-ux.test.ts"].map(
          (path) => `--allow-fs-read=${join(import.meta.dirname, "..", path)}`,
        ),
        "--experimental-test-module-mocks",
        "--disable-warning=ExperimentalWarning",
        "--import",
        import.meta.url,
        cli,
        "evaluate",
        ...args,
      ],
      { cwd, env: {}, encoding: "utf8", timeout: 10000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, exit, result.stderr);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private-marker|Discount is applied|Double discount|\n\s+at /,
    );
    if (exit === 1) {
      assert.equal(result.stdout, "");
      return result.stderr;
    }
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert.equal(report.complete, exit === 0);
    if (exit === 2) assert.equal(report.score, null);
    return report;
  }

  test("evaluate explains usage, unreadable files, bad IDs and missing runs on stderr", (t) => {
    assert.match(
      run(t, 1, []),
      /score FILE.*record FILE.*show RUN_UUID.*accept RUN_UUID.*docs\/evaluation.md/,
    );
    assert.match(run(t, 1, ["score", "private-marker"]), /regular UTF-8 JSON.*8 MiB.*retry/);
    assert.match(run(t, 1, ["show", "private-marker"]), /lowercase UUID.*evaluate -- record FILE/);
    assert.match(run(t, 1, ["accept", id]), /not found.*evaluate -- record FILE.*retry/);
    const invalid = crab([], [{ ...check, candidate: "pass" }]);
    assert.match(
      run(t, 1, ["record", "run.json"], invalid),
      /cases\.0\.checks\.candidate.*null for an empty review.*retry/,
    );
  });

  test("evaluate distinguishes a diagnostic score from an approvable first record", (t) => {
    const diagnostic = run(t, 0, ["score", "run.json"], fixture);
    assert.equal(diagnostic.score, 0.5);
    assert.match(diagnostic.next, /Diagnostic only.*internal full/);
    const preview = run(t, 0, ["score", "run.json"], full);
    assert.match(preview.next, /No writes.*evaluate -- record FILE/);
    const first = run(t, 0, ["record", "run.json"], full);
    assert.deepEqual([first.id, first.accepted, first.canAccept], [id, false, true]);
    assert.deepEqual(first.comparison, {
      sample: 0,
      mean: null,
      vsMeanPP: null,
      approved: null,
      vsApprovedPP: null,
      investigate: false,
      hold: false,
      paired: [],
    });
    assert.ok(first.next.endsWith(`local admin: npm run evaluate -- accept ${id}`));
  });

  test("evaluate counts an empty review as a completed zero, not missing evidence", (t) => {
    const empty = run(t, 0, ["score", "run.json"], crab([], [check]));
    assert.deepEqual([empty.score, empty.eligible, empty.errors], [0, 1, 0]);
    const input = crab(["private-marker"], [check, { ...check, id: "other", candidate: "pass" }]);
    const missing = run(t, 2, ["record", "run.json"], input);
    assert.deepEqual(
      [missing.id, missing.canAccept, missing.eligible, missing.passed],
      [id, false, 2, 1],
    );
    assert.deepEqual(missing.cases[0].errorChecks, [check.id]);
    assert.match(
      missing.next,
      /errorChecks.*restore missing evidence.*retry.*No score or approval/,
    );
    const excluded = run(t, 2, ["score", "run.json"], crab([], [{ ...check, original: "pass" }]));
    assert.deepEqual(excluded.cases[0].excluded, [check.id]);
    assert.match(excluded.next, /no eligible checks.*original\/human.*retry.*No score or approval/);
  });
}
