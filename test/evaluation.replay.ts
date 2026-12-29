import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { validate } from "../src/evaluation/input.ts";
import { score } from "../src/evaluation/score.ts";

for (const suite of ["martian", "crab"]) {
  test(`pinned ${suite} published results`, () => {
    const directory = process.env.EVALUATION_INPUTS;
    assert.ok(
      directory,
      "Set EVALUATION_INPUTS to the directory of pinned inputs in docs/evaluation.md",
    );
    const data = execFileSync("python3", [`scripts/replay_${suite}.py`, directory], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    const input = validate(JSON.parse(data));
    assert.equal(input.suite, suite);
    assert.equal(input.origin, "replay");
    assert.equal(input.mode, "full");
    const result = score(input);
    assert.ok(result.complete);
    if (suite === "martian") {
      assert.ok("tp" in result);
      assert.deepEqual(
        [result.cases.length, result.tp, result.fp, result.fn, result.criticalMisses, result.score],
        [50, 65, 97, 93, 7, 0.40625],
      );
    } else {
      assert.ok("passed" in result);
      assert.deepEqual(
        [
          result.cases.length,
          result.passed,
          result.eligible,
          result.unclassified.eligible,
          result.score,
        ],
        [184, 47, 234, 234, 47 / 234],
      );
    }
  });
}
