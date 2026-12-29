import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Request } from "../src/review/gateway.ts";
import type { Selection } from "../src/review/material.ts";

const root = join(import.meta.dirname, "..");
const cli = join(root, "src/cli.ts");
const pins = ["42", "a".repeat(40), "b".repeat(40)];

// Preload only in the restricted CLI child. Keep parsing, run/show, signals and accounting real.
if (process.argv[1] === cli) {
  assert.equal(process.permission.has("net"), false);
  assert.equal(process.permission.has("child"), false);
  assert.equal(process.permission.has("fs.read", join(root, ".env")), false);
  const scenario = process.env.SCENARIO;
  mock.module("node:fs", {
    exports: {
      ...fs,
      readFileSync(path: string) {
        assert.equal(path, ".env");
        return scenario === "missing" ? "" : "AI_GATEWAY_API_KEY=fixture-private";
      },
    },
  });
  mock.module("../src/config.ts", {
    exports: { SetupError: class extends Error {}, loadConfig: () => ({}) },
  });
  mock.module("../src/review/material.ts", {
    exports: {
      material: (_db: unknown, { modes, pr, target, head }: Selection) =>
        modes.map((mode) => ({
          scope: { mode, pr, target, head, coverage: { changedLines: 1 } },
          fingerprint: mode,
          input: {
            lines: [
              { anchor: 1, path: "src/test.ts", side: "head", line: 1, text: "fixture-private" },
            ],
          },
        })),
    },
  });

  // Carry only the preceding private report between invocations, never a database or file.
  const prior = JSON.parse(process.env.PRIOR ?? "null");
  let job = prior;
  const db = {
    query(sql: string, values: unknown[]) {
      const [id, value] = values;
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
      if (sql.includes("pg_advisory_unlock")) return;
      if (sql.startsWith("SELECT id FROM review.jobs"))
        return { rows: prior?.fingerprint === id ? [prior] : [] };
      if (sql.startsWith("WITH reservation"))
        job = { id, attempts: [], fingerprint: values[3], scope: values[4] };
      else if (sql.includes("INSERT INTO telemetry.attempts")) {
        assert.equal(value, job.id);
        job.attempts.push({ stage: values[2], outcome: values[3], output: values[8] });
      } else if (sql.startsWith("INSERT INTO review.reports")) {
        assert.equal(id, job.id);
        job.result = value;
      } else if (sql.includes("FROM review.jobs"))
        return { rows: job?.id === id ? [{ ...job, result: job.result ?? job }] : [] };
      else if (sql.includes("FROM telemetry.attempts")) return { rows: job.attempts };
      else assert.fail("Unexpected SQL");
    },
    end() {
      for (const signal of ["SIGINT", "SIGTERM"]) assert.equal(process.listenerCount(signal), 0);
    },
  };
  mock.module("../src/db.ts", {
    exports: {
      connect: (_config: unknown, role: string) => {
        assert.equal(role, "app");
        return db;
      },
      transaction: assert.fail,
    },
  });
  mock.module("../src/review/gateway.ts", {
    exports: {
      gateway({ signal, model, prompt }: Request) {
        const usage = { model, output: 7 };
        if (scenario === "limited" && job.scope.mode === "context")
          return { usage, failure: "rate-limit" };
        if (scenario === "success" || scenario === "limited")
          return { usage, text: '{"findings":[]}' };
        const verifying = Boolean(JSON.parse(prompt).candidates);
        if (scenario === "SIGINT" || (scenario === "SIGTERM" && verifying)) {
          process.emit(scenario, scenario);
          if (scenario === "SIGINT") signal.throwIfAborted();
          return { usage, text: '{"keep":[1]}' };
        }
        const finding = {
          anchor: 1,
          severity: "high",
          trigger: "Ao abrir a página",
          impact: "Falha na compra.",
          evidence: "O endereço fica vazio.",
          remedy: "Restaure o link de pagamento.",
        };
        return { usage, text: JSON.stringify({ findings: [finding] }) };
      },
    },
  });
} else {
  function review(
    args: string[],
    expected: RegExp | 0 | 2 | 130,
    scenario = "missing",
    prior?: unknown,
  ) {
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        ...["src", "node_modules", "package.json", "test/p6-usability.test.ts"].map(
          (path) => `--allow-fs-read=${join(root, path)}`,
        ),
        "--experimental-test-module-mocks",
        "--import",
        import.meta.url,
        cli,
        "review",
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: { SCENARIO: scenario, PRIOR: JSON.stringify(prior ?? null) },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, expected instanceof RegExp ? 1 : expected, result.stderr);
    assert.doesNotMatch(result.stderr + result.stdout, /fixture-private|\n\s+at /);
    if (expected instanceof RegExp) {
      assert.equal(result.stdout, "");
      assert.match(result.stderr, expected);
      return;
    }
    const report = JSON.parse(result.stdout);
    if (expected === 130) {
      assert.match(result.stderr, /Cancelling review; checking the ledger/);
      assert.ok(result.stderr.includes(report.reports[0].id));
    }
    if (prior) assert.equal(result.stderr.includes("Shadow review "), args.includes("--rerun"));
    return report;
  }

  test("review CLI: fix conflicting flags, inspect preflight, reuse a failure and explicitly retry only context", () => {
    review([...pins, "--context", "--compare"], /Remove --context.*npm run review/);
    const plan = review([...pins, "--compare"], 0);
    assert.equal(plan.status, "preflight only, not reviewed");
    assert.deepEqual(
      plan.scopes.map(({ mode }: { mode: string }) => mode),
      ["diff", "context"],
    );
    assert.match(plan.next, /Only after approval.*charges.*--live/);
    const comparison = [...pins, "--compare", "--live"];
    review(comparison, /AI_GATEWAY_API_KEY.*omit --live and --rerun/);
    const failed = review(comparison, 2, "limited");
    assert.equal(failed.status, "incomplete");
    assert.equal(failed.comparison[0].status, "reviewed");
    assert.equal(failed.comparison[1].status, "failed");
    assert.match(failed.comparison[1].recovery, /Wait.*rate limit/);
    assert.match(failed.next, /only the failed arm.*--live --rerun.*charges/);
    const prior = failed.reports[1];
    const args = [...pins, "--context", "--live"];
    assert.equal(prior.attempts[0].output, 7);
    assert.equal(prior.attempts[0].outcome, "failed");
    const repeated = review(args, 2, "success", prior);
    assert.deepEqual(repeated.reports, [{ ...prior, reused: true }]);
    const retry = review([...args, "--rerun"], 0, "success", prior);
    assert.equal(retry.status, "reviewed");
    assert.equal(retry.comparison.length, 1);
    assert.equal(retry.comparison[0].mode, "context");
    assert.notEqual(retry.reports[0].id, prior.id);
    assert.deepEqual(retry.reports[0].findings, []);
    assert.equal(retry.comparison[0].recordedCalls, 1);
  });

  test("review CLI: interrupt discovery or verification, stop comparison and recover by UUID", () => {
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const interrupted = review([...pins, "--compare", "--live"], 130, signal);
      assert.equal(interrupted.status, "cancelled");
      assert.match(interrupted.next, /Check recorded attempts.*--rerun.*charges/);
      assert.equal(interrupted.reports.length, 1);
      const prior = interrupted.reports[0];
      assert.equal(prior.mode, "diff");
      assert.equal(prior.status, "cancelled");
      assert.deepEqual(prior.findings, []);
      assert.deepEqual(prior.attempts, [
        ...(signal === "SIGTERM"
          ? [{ stage: "shadow_diff_discover", outcome: "succeeded", output: 7 }]
          : []),
        signal === "SIGINT"
          ? { stage: "shadow_diff_discover", outcome: "cancelled" }
          : { stage: "shadow_diff_verify", outcome: "cancelled", output: 7 },
      ]);
      const saved = review(["show", prior.id], 2, "missing", prior);
      assert.equal(saved.status, "incomplete");
      assert.equal(saved.comparison[0].status, "cancelled");
      assert.deepEqual(saved.reports[0].attempts, prior.attempts);
    }
  });
}
