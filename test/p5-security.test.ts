import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { SetupError } from "../src/config.ts";
import { readInput, validate } from "../src/evaluation/input.ts";

const marker = "private-artifact-marker";
const fixture = "test/fixtures/martian.json";

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "sentinela-evaluation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("readInput refuses symlinks, directories, malformed UTF-8, trailing JSON and oversized files", async (t) => {
  const dir = await directory(t);
  const file = join(dir, marker);
  const link = join(dir, "link");
  const reject = (path: string) =>
    assert.throws(
      () => readInput(path),
      (error) =>
        error instanceof SetupError &&
        /regular UTF-8 JSON/.test(error.message) &&
        !error.message.includes(marker),
    );
  const data = JSON.stringify(readInput(fixture));
  await writeFile(file, data.padEnd(8 * 1024 * 1024));
  assert.equal(readInput(file).suite, "martian");
  await symlink(file, link, "file");
  reject(link);
  reject(dir);
  await writeFile(file, " ", { flag: "a" });
  reject(file);
  await writeFile(file, `${data}{}`);
  reject(file);
  const malformed = Buffer.from(data);
  const offset = malformed.indexOf("Discount");
  assert.notEqual(offset, -1);
  malformed[offset] = 0xff;
  await writeFile(file, malformed);
  reject(file);
});

test("validate rejects hidden fields and invalid finding strings without echoing private data", () => {
  const input = readInput(fixture);
  assert.equal(input.suite, "martian");
  const c = input.cases[0];
  assert.ok(c);
  const check = { id: "x", kind: "structural", original: "fail", human: "pass", candidate: "fail" };
  for (const payload of [
    { ...input, [marker]: true },
    { ...input, reviewer: { ...input.reviewer, ["__proto__"]: { trace: marker } } },
    { ...input, cases: [{ ...c, reference: marker }] },
    { ...input, cases: [{ ...c, issues: c.issues.map((i) => ({ ...i, raw: marker })) }] },
    {
      ...input,
      suite: "crab",
      cases: [
        {
          id: c.id,
          revision: c.revision,
          review: [marker],
          checks: [{ ...check, script: marker }],
        },
      ],
    },
    ...["\0", "\ud800", "x".repeat(32768)].map((suffix) => ({
      ...input,
      cases: [{ ...c, review: [marker + suffix] }],
    })),
  ]) {
    assert.throws(
      () => validate(payload),
      (error) => error instanceof SetupError && !error.message.includes(marker),
    );
  }
});

test("evaluate score needs no config, writes, network or subprocesses and omits review and issue text", async (t) => {
  const dir = await directory(t);
  const file = join(dir, marker);
  const input = readInput(fixture);
  assert.equal(input.suite, "martian");
  for (const c of input.cases) {
    c.review = [`throw new Error('${marker}')`];
    for (const issue of c.issues) issue.text = marker;
  }
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "--permission",
        ...["src", "node_modules", "package.json", file].map(
          (p) => `--allow-fs-read=${resolve(p)}`,
        ),
        resolve("src/cli.ts"),
        "evaluate",
        "score",
        file,
      ],
      { cwd: dir, env: {}, encoding: "utf8", timeout: 10000 },
    );
  await writeFile(file, JSON.stringify(input));
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stderr, "");
  assert.equal(JSON.parse(valid.stdout).score, 0.5);
  assert.doesNotMatch(valid.stdout, /private-artifact-marker/);
  await writeFile(file, JSON.stringify({ ...input, [marker]: marker }));
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /only documented fields/);
  assert.doesNotMatch(invalid.stderr, /private-artifact-marker/);
});
