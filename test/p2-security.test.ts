import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SetupError } from "../src/config.ts";
import { eligible, sanitize, sanitizeSource } from "../src/index/privacy.ts";
import { landing } from "./landing.ts";

test("pin accepts only the exact remote-tracking ref or full commit IDs, never peeled tags", (t) => {
  const { repo, git, commit } = landing(t);
  const sha = commit({ "src/example.ts": "export const example = 1;" });
  git("tag", "-a", "fixture", "-m", "annotated", sha);
  const tag = git("rev-parse", "fixture");
  const tree = git("rev-parse", `${sha}^{tree}`);
  const blob = git("rev-parse", `${sha}:src/example.ts`);
  assert.throws(() => repo.pin("origin/main"), SetupError);
  git("update-ref", "refs/remotes/origin/main", sha);
  assert.equal(repo.pin("origin/main"), sha);
  assert.equal(repo.pin(sha), sha);
  for (const ref of [
    "HEAD",
    "main",
    "--all",
    sha.slice(0, 12),
    "A".repeat(40),
    `${sha}\n${sha}`,
    "0".repeat(40),
    tag,
    tree,
    blob,
  ]) {
    assert.throws(() => repo.pin(ref), SetupError, ref);
  }
  assert.throws(() => repo.manifest(tag), SetupError);
  assert.throws(() => repo.blobs([sha]), SetupError);
});

test("mergeBase rejects two equally valid ancestors rather than choosing a revision", (t) => {
  const { repo, git, commit } = landing(t);
  const base = commit({ "src/base.ts": "base" });
  const tree = git("rev-parse", `${base}^{tree}`);
  const branch = (message: string) => git("commit-tree", tree, "-p", base, "-m", message);
  const a = branch("a");
  const b = branch("b");
  const left = git("commit-tree", tree, "-p", a, "-p", b, "-m", "left");
  const right = git("commit-tree", tree, "-p", b, "-p", a, "-m", "right");
  assert.throws(() => repo.mergeBase(left, right), /unique Git merge base/);
});

test("manifest uses pinned regular blobs, ignoring symlinks, gitlinks and local replacements", (t) => {
  const { repo, git, commit } = landing(t);
  const initial = commit({
    "src/regular.ts": "regular",
    "scripts/example.mjs": "executable",
    "docs/CLAUDE.md": "excluded instructions",
  });
  const blob = git("rev-parse", `${initial}:src/regular.ts`);
  git("update-index", "--chmod=+x", "scripts/example.mjs");
  git("update-index", "--add", "--cacheinfo", `120000,${blob},src/link.ts`);
  git("update-index", "--add", "--cacheinfo", `160000,${initial},src/module.ts`);
  git("commit", "-qm", "modes");
  const pinned = git("rev-parse", "HEAD");
  git("update-index", "--force-remove", "src/regular.ts");
  const replacement = git("commit-tree", git("write-tree"), "-m", "replacement");
  git("replace", pinned, replacement);
  git("replace", blob, git("rev-parse", `${initial}:scripts/example.mjs`));
  const files = repo.manifest(pinned);
  assert.deepEqual([...files.keys()], ["scripts/example.mjs", "src/regular.ts"]);
  assert.equal(repo.blobs([blob]).get(blob), "regular");
});

test("blobs skip binary, invalid UTF-8, LFS, key and oversized payloads without losing adjacent text", (t) => {
  const { repo, root, commit } = landing(t);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/invalid.ts"), Buffer.from([0xff]));
  const limit = "a".repeat(1024 * 1024);
  const sha = commit({
    "src/binary.ts": "a\0b",
    "src/control.ts": "a\x01b",
    "src/lfs.ts": "version https://git-lfs.github.com/spec/v1\n",
    "src/marker.ts": "-----BEGIN RSA PRIVATE KEY-----\nfixture\n",
    "src/large.ts": `${limit}b`,
    "src/limit.ts": limit,
    "src/text.ts": "ação\n",
  });
  const files = repo.manifest(sha);
  assert.equal(files.size, 8);
  const texts = repo.blobs([...files.values(), ...files.values()]);
  assert.equal(texts.size, 2);
  assert.equal(texts.get(files.get("src/limit.ts") ?? "")?.length, limit.length);
  assert.equal(texts.get(files.get("src/text.ts") ?? ""), "ação\n");
});

test("eligible rejects sensitive, generated and instruction paths, including inside source exceptions", () => {
  for (const path of [
    "README.md",
    "content/published.json",
    "src/pages/[slug].astro",
    "tests/ui.test.ts",
    "docs/handoff.md",
    "scripts/build/site.mjs",
    "src/modules/company-leads/form.ts",
    "src/modules/course-campaigns/contact.ts",
  ]) {
    assert.equal(eligible(path), true, path);
  }
  for (const path of [
    "content/draft.json",
    "src/../file.ts",
    "src/.env.ts",
    "src/publicAPIKey.ts",
    "src/modules/company-leads/leadsData.ts",
    "scripts/build/userRecords.ts",
    "src/output.generated.ts",
    "src/vendor/a.js",
    "docs/AGENTS.md",
    "docs/guide/copilot-instructions.md",
    "docs/SKILL.md",
    "docs/guide\nname.md",
    "src/12345678901.ts",
  ]) {
    assert.equal(eligible(path), false, path);
  }
});

test("redaction removes headers, URL credentials, personal data and typed defaults while preserving lines", () => {
  const notes = [
    "Authorization: Bearer fixtureAuth",
    "Set-Cookie: id=fixtureCookie; Path=/",
    "https://fixtureUser:fixturePass@example.invalid/page?x=fixtureQuery&y=fixtureOther",
    "fixtureMail@example.invalid 123.456.789-01 +55 (11) 99999-8888",
    "ghp_fixtureProvider",
  ].join("\n");
  const safe = sanitize(notes);
  assert.doesNotMatch(safe, /fixture|123\.456|99999/);
  assert.match(safe, /example\.invalid\/page/);
  const settings = [
    'const options = { ["password"]: process.env.VALUE ?? "fixture-marker" };',
    'options.password ||= getValue("fixture-marker");',
    '({password = input ?? "fixture-marker"} = options);',
    '(options.password as string) = input ?? "fixture-marker";',
    'enum Settings { password = "fixture-marker" }',
    'const { password: alias = read("fixture-marker") } = options;',
  ].join("\n");
  for (const [name, content] of [
    ["src/widget.ts", settings],
    ["docs/widget.md", 'password: Extract<string, string> = "fixture-marker"'],
    ["src/widget.astro", `---\r\n${settings}\r\n---\r\n<p>Olá</p><script>${settings}</script>`],
  ] as const) {
    const result = sanitizeSource(name, content);
    assert.match(result, /REDACTED/);
    assert.doesNotMatch(result, /fixture-marker/);
    assert.equal(result.split("\n").length, content.split("\n").length);
  }
  const raw = [
    "class Client {",
    "  private apiKey: string = makeValue(",
    "    'fixtureClass',",
    "  );",
    "  send(sessionId: string = 'fixtureParam') {}",
    "}",
    "export const publicMarker = 1;",
  ].join("\n");
  const redacted = sanitizeSource("src/example.ts", raw);
  assert.doesNotMatch(redacted, /fixture|makeValue/);
  assert.equal(redacted.split("\n")[6], "export const publicMarker = 1;");
});
