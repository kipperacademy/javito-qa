import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { SetupError } from "../src/config.ts";
import { indexPair, prepare } from "../src/index/commands.ts";
import { landing } from "./landing.ts";

const sha = "a".repeat(40);

test("CLI rejects bad arguments before setup and keeps diagnostics off JSON stdout", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "sentinela-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  for (const [args, guidance] of [
    [["index", "origin/main", "private-marker", "--embed"], /HEAD_SHA.*40-character lowercase/],
    [["search", sha], /Usage: npm run search.*path, symbol or words.*npm run index/],
  ] as const) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: {} });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, guidance);
    assert.doesNotMatch(result.stderr, /private-marker|\.env|\n\s+at /);
  }
});

test("migration timeout diagnostics give retry guidance without printing raw errors", () => {
  for (const code of ["55P03", "57014"]) {
    const mock = `import {Client} from "pg";
      Client.prototype.connect = async () => { throw Object.assign(new Error("private-marker"), { code: "${code}" }); };
      process.argv[2] = "migrate";
      await import("./src/cli.ts");`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", mock], {
      encoding: "utf8",
      env: { SENTINELA_APP_PASSWORD: "a".repeat(64), SENTINELA_ADMIN_PASSWORD: "b".repeat(64) },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      code === "55P03" ? /lock.*index jobs.*npm run db:migrate/ : /timed out.*npm run db:migrate/,
    );
    assert.doesNotMatch(result.stderr, /private-marker|Check pending SQL/);
  }
});

test("prepare identifies the invalid field and gives a usable correction", () => {
  assert.throws(
    () => prepare("index", ["main"]),
    /Invalid BASE_SHA.*origin\/main.*40-character lowercase/,
  );
  assert.throws(
    () => prepare("search", [sha.toUpperCase(), "fixture"]),
    /indexed SHA.*40 lowercase hexadecimal.*npm run index/,
  );
  for (const term of ["  ", "--unknown", "é".repeat(513)]) {
    assert.throws(
      () => prepare("search", [sha, term]),
      /search query.*1024 UTF-8 bytes.*no leading hyphen.*sharedPreference/,
    );
  }
  assert.doesNotThrow(() => prepare("search", [sha, "é".repeat(512)]));
});

test("prepared local search distinguishes a cited hit, no matches, no chunks and an absent revision", async (t) => {
  const hit = {
    path: "src/ux/item.ts",
    kind: "declaration",
    symbol: "item",
    start: 2,
    end: 2,
    text: "export const item = 1;",
    reason: "exact",
  };
  // Script revision, exact seeds and ranked hits without opening a connection.
  function run(term: string, ...replies: unknown[][]) {
    const db = new Client();
    t.mock.method(db, "query", async () => {
      const rows = replies.shift();
      assert.ok(rows);
      return { rows, rowCount: rows.length };
    });
    return prepare("search", [sha, term])(db);
  }
  const indexed = [{ searchable: true }];
  const seeds = [{ path: hit.path, file_id: "fixture" }];
  const response = { sha, mode: "local", flows: [], missingAnchors: [] };
  assert.deepEqual(await run("item", indexed, seeds, [hit]), {
    ...response,
    results: [{ ...hit, sha, module: "src/ux" }],
  });
  for (const [empty, hint] of [
    [await run("unknown", indexed, [], []), /No matches.*exact path.*fewer words/],
    [await run("unknown", [{ searchable: false }]), /No searchable chunks.*skipped paths/],
  ] as const) {
    assert.ok("hint" in empty);
    assert.match(empty.hint ?? "", hint);
    assert.deepEqual(empty, { ...response, results: [], hint: empty.hint });
  }
  await assert.rejects(
    run("item", []),
    (error) => error instanceof SetupError && error.message.includes(`npm run index -- ${sha}`),
  );
});

test("index progress identifies each pinned revision; summary guides search on the head", async (t) => {
  const { repo, commit } = landing(t);
  const base = commit({ "ignored.txt": "fixture" });
  const path = "src/ux/item.ts";
  const head = commit({ [path]: "export const item = 1;" });
  const db = new Client();
  const manifest = [
    [],
    [{ path, blob: repo.manifest(head).get(path), skipped: false }],
    [],
    [],
    [],
  ];
  t.mock.method(db, "query", async (sql: string) => ({
    rowCount: 1,
    rows: sql.includes("SELECT f.path") ? manifest.shift() : [],
  }));
  const progress = t.mock.method(console, "error", () => {});
  const summary = await indexPair(db, repo, base, head);
  assert.deepEqual(
    progress.mock.calls.map((call) => call.arguments),
    [[`Indexing ${base} locally…`], [`Indexing ${head} locally…`]],
  );
  assert.equal(summary.planCommand, `npm run flows -- ${base} ${head}`);
  assert.equal(summary.next, `npm run search -- ${head} sharedPreference`);
  assert.deepEqual(summary.head, { sha: head, files: 1, parsed: 1, skipped: [], chunks: 1 });
  assert.deepEqual(summary.base, { sha: base, files: 0, parsed: 0, skipped: [], chunks: 0 });
  const empty = await indexPair(db, repo, base);
  assert.match(empty.next, /No searchable chunks.*skipped paths/);
  const before = progress.mock.callCount();
  const ancestor = await indexPair(db, repo, head, base);
  assert.equal(progress.mock.callCount() - before, 1);
  assert.equal(ancestor.planCommand, `npm run flows -- ${head} ${base}`);
  assert.equal(ancestor.target, head);
  assert.equal(ancestor.head?.sha, base);
  assert.equal(ancestor.head?.parsed, 0);
  assert.deepEqual(ancestor.changes, { added: [], modified: [], deleted: [] });
});
