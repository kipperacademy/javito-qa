import assert from "node:assert/strict";
import { chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { sanitizeSource } from "../src/index/privacy.ts";
import { patch, scrub } from "../src/review/patch.ts";
import { landing } from "./landing.ts";

test("patch returns only physical changed lines on the correct sides of each hunk", (t) => {
  const { commit, repo } = landing(t);
  const base = commit({
    "src/blank.ts": "a\nb\n",
    "src/edit.ts": "before\nold\nafter\nmore\nlast\n",
    "src/old.ts": "gone\nforever",
  });
  const head = commit({
    "src/blank.ts": "a\n\nb\n",
    "src/edit.ts": "before\nnew\nextra\nafter\nmore\nchanged\n",
    "src/new.ts": "added\n\n  tail ",
    "src/old.ts": null,
  });
  assert.deepEqual(patch(repo, base, head, repo.changes(base, head)), {
    lines: [
      { path: "src/blank.ts", side: "head", line: 2, text: "" },
      { path: "src/edit.ts", side: "base", line: 2, text: "old" },
      { path: "src/edit.ts", side: "head", line: 2, text: "new" },
      { path: "src/edit.ts", side: "head", line: 3, text: "extra" },
      { path: "src/edit.ts", side: "base", line: 5, text: "last" },
      { path: "src/edit.ts", side: "head", line: 6, text: "changed" },
      { path: "src/new.ts", side: "head", line: 1, text: "added" },
      { path: "src/new.ts", side: "head", line: 2, text: "" },
      { path: "src/new.ts", side: "head", line: 3, text: "  tail " },
      { path: "src/old.ts", side: "base", line: 1, text: "gone" },
      { path: "src/old.ts", side: "base", line: 2, text: "forever" },
    ],
    omittedFiles: 0,
  });
});

test("patch diffs raw lines but projects both entire CRLF sources through redaction", (t) => {
  const { commit, repo } = landing(t);
  const source = (n: number) =>
    [
      "const password = get(",
      `  'fixturePassword${n}',`,
      ");",
      "const VERCEL_PROJECT_ID: string = get(",
      `  'fixtureProject${n}',`,
      ");",
      `show(${n});`,
    ].join("\r\n");
  const base = commit({
    "src/a.ts": "// vck_fixtureFirst\n// vck_fixtureSecond\nkeep\n",
    "src/b.ts": source(1),
  });
  const head = commit({
    "src/a.ts": "// vck_fixtureSecond\nkeep\nshow();\n",
    "src/b.ts": source(2),
  });
  const result = patch(repo, base, head, repo.changes(base, head));
  assert.equal(result.omittedFiles, 0);
  assert.doesNotMatch(JSON.stringify(result), /fixture|\\r|keep|password|PROJECT_ID/i);
  assert.deepEqual(result.lines.slice(0, 2), [
    { path: "src/a.ts", side: "base", line: 1, text: "// [REDACTED]" },
    { path: "src/a.ts", side: "head", line: 3, text: "show();" },
  ]);
  for (const side of ["base", "head"]) {
    const changed = result.lines.filter((line) => line.side === side && line.path === "src/b.ts");
    assert.deepEqual(
      changed.map(({ line }) => line),
      [2, 5, 7],
    );
    assert.equal(changed.at(-1)?.text, side === "base" ? "show(1);" : "show(2);");
  }
});

test("patch counts whole-file omissions without exposing paths or counting Git exclusions twice", (t) => {
  const { commit, git, root, repo } = landing(t);
  git("config", "core.filemode", "true");
  const base = commit({
    "src/mode.ts": "fixture\n",
    "src/noop.ts": 'const apiKey = "fixtureOld";\n',
    "src/binary.ts": "fixture\0binary",
    "src/lfs.ts": "fixture\n",
  });
  chmodSync(join(root, "src/mode.ts"), 0o755);
  symlinkSync("mode.ts", join(root, "src/link.ts"));
  const head = commit({
    "src/secret.ts": "fixture",
    "src/vcp_fixture.ts": "fixture",
    "src/vck_fixture.ts": "fixture",
    "src/vercel_fixture.ts": "fixture",
    "content/published.json": '{"name":"fixture"}',
    "src/noop.ts": 'const apiKey = "fixtureNew";\n',
    "src/binary.ts": "fixture\n",
    "src/lfs.ts": "version https://git-lfs.github.com/spec/v1\n",
    "src/cr.ts": "fixture\runstable",
    "src/empty.ts": "",
    // Sanitization collapses the last physical row into a trailing newline.
    "src/mismatch.ts": "show();\nconst password = `fixture\nfixture`",
    "src/redacted.ts": "vcp_fixture\n",
    "src/ok.ts": "ok\n",
  });
  const changes = repo.changes(base, head);
  // Provider-like paths are now excluded before even reading their blobs.
  assert.equal(changes.excluded, 5);
  assert.deepEqual(patch(repo, base, head, changes), {
    lines: [{ path: "src/ok.ts", side: "head", line: 1, text: "ok" }],
    omittedFiles: 9,
  });
});

test("patch budgets escaped UTF-8 JSON and never emits part of an oversized file", (t) => {
  const { commit, repo } = landing(t);
  const base = commit({ "src/large.ts": "a\n".repeat(150_000) });
  const source = `${'"é'.repeat(220)}\n`.repeat(200);
  const head = commit({
    "src/a.ts": source,
    "src/b.ts": source,
    "src/large.ts": `${"a\n".repeat(150_000)}extra`,
    "src/long.ts": `x\n${"x".repeat(5000)}`,
    "src/many.ts": "x\n".repeat(2000),
    "src/z.ts": "last",
  });
  const tooLarge = repo.manifest(base).get("src/large.ts");
  assert.ok(tooLarge);
  assert.equal(repo.blobs([tooLarge], 256 * 1024).size, 0);
  const result = patch(repo, base, head, repo.changes(base, head));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 320 * 1024);
  assert.equal(result.omittedFiles, 4);
  assert.equal(result.lines.length, 201);
  assert.equal(result.lines[199]?.path, "src/a.ts");
  assert.equal(result.lines[200]?.path, "src/z.ts");
});

test("Markdown ignores arbitrarily padded credentials before parsing", () => {
  for (const key of ["**password**", "__password__", "~~token~~", "**`API_KEY`**", "pwd"]) {
    assert.equal(sanitizeSource("docs/guide.md", `${key}: fixture-marker\n`), "");
  }
  for (const path of ["src/a.ts", "src/b.css", "src/c.astro", "docs/guide.md"]) {
    for (const label of ["**password**", "__token__", "<b>senha</b>", "`api_key`"]) {
      const text = `/** ${label}: fixture-marker */`;
      assert.doesNotMatch(sanitizeSource(path, text), /fixture-marker/);
      assert.doesNotMatch(scrub(text), /fixture-marker/);
      assert.doesNotMatch(scrub("/** **password:** fixture-marker */"), /fixture-marker/);
    }
  }
  for (const text of [
    "`password:` fixture-marker",
    "`db_password:` fixture-marker",
    "[password](https://example.invalid/page(a)): fixture-marker",
    "<strong>password</strong><span>: fixture-marker</span>",
    "[password](#setup): fixture-marker",
    "<strong>password</strong><span>:</span> fixture-marker",
  ]) {
    assert.doesNotMatch(sanitizeSource("src/a.ts", `/** ${text} */`), /fixture-marker/);
    assert.doesNotMatch(scrub(text), /fixture-marker/);
  }
  const template = `const title = \`Olá \${name}\`;`;
  assert.equal(sanitizeSource("src/a.ts", template), template);
  const label = "<label>E-mail</label>";
  assert.equal(sanitizeSource("src/a.astro", label), label);
  const headers = "const headers = { Authorization: `Bearer fixture-marker` };";
  assert.match(sanitizeSource("src/a.ts", headers), /headers.*REDACTED/);
  assert.equal(sanitizeSource("docs/guide.md", "vercel_".repeat(100000)), "");
  assert.equal(sanitizeSource("docs/guide.md", `password:${" ".repeat(100000)}value\n`), "");
});

test("diff work bounds are independent of the host clock", (t) => {
  const { commit, repo } = landing(t);
  const path = "src/clock.ts";
  const base = commit({ [path]: "a\nb\nc\n" });
  const head = commit({ [path]: "b\na\nc\n" });
  const diff = repo.changes(base, head);
  const expected = patch(repo, base, head, diff);
  assert.equal(expected.omittedFiles, 0);
  let now = Date.now();
  t.mock.method(Date, "now", () => {
    now += 101;
    return now;
  });
  assert.deepEqual(patch(repo, base, head, diff), expected);
});

test("scrub masks deployment settings, additional provider keys and standard private fields", () => {
  for (const value of [
    "VERCEL_ORG_ID=team_fixture",
    '"VERCEL_PROJECT_ID": "prj_fixture"',
    "VERCEL_TOKEN: string = read(\n'fixture'\n)",
    "AI_GATEWAY_API_KEY='fixture'",
    "vck_fixture vcp_fixture vercel_fixture whsec_fixture npm_fixture",
    "fixture@example.invalid Bearer fixture",
  ]) {
    const safe = scrub(value);
    assert.match(safe, /REDACTED/);
    assert.doesNotMatch(safe, /fixture/);
  }
  assert.equal(scrub("src/pages/[slug].astro"), "src/pages/[slug].astro");
});
