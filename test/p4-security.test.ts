import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { crc32 } from "node:zlib";
import { SetupError } from "../src/config.ts";
import { LandingGit } from "../src/index/git.ts";
import { evidence, screenshot } from "../src/qa/evidence.ts";
import { inputs } from "../src/qa/inputs.ts";
import { png, success } from "./qa-provider.ts";

test("inputs excludes environment and cross-host files and rejects sensitive paths before reading blobs", (t) => {
  const git = new LandingGit("synthetic");
  const excluded = [".env", ".env.local", ".npmrc", "tests/analytics/cross-host/marker.ts"];
  let paths = excluded;
  t.mock.method(git, "tree", function* () {
    for (const path of paths) yield { path, regular: true, id: "a".repeat(40) };
  });
  const read = t.mock.method(git, "binaryBlobs", (ids: string[]) => {
    assert.deepEqual(ids, []);
    return new Map();
  });
  const prepare = () => inputs(git, "b".repeat(40));
  assert.throws(prepare, /Missing or changed package\.json/);
  for (const path of [
    "src/marker/.env.ts",
    "src/marker/customerRecords.ts",
    "tests/landing/marker/accessToken.ts",
    "public/marker/private-key.png",
    "public/marker/../asset.png",
    "public/marker/node_modules/asset.png",
  ]) {
    paths = [...excluded, path];
    assert.throws(
      prepare,
      (error) =>
        error instanceof SetupError &&
        /unsupported/.test(error.message) &&
        !error.message.includes("marker"),
    );
  }
  assert.equal(read.mock.callCount(), 1);
});

test("evidence rejects malformed JSON, unbounded counts and raw browser data at every level", () => {
  const url = "https://example.invalid/?lp_click_id=synthetic-marker";
  const valid = JSON.stringify(success);
  assert.throws(() => evidence(valid.slice(0, -1)));
  assert.throws(() => evidence(`${valid}\n${url}`));
  for (const change of [
    { error: url },
    { captures: ["home", "../marker"] },
    { original: { ...success.original, url } },
    { network: { ...success.network, requests: [url] } },
    { activations: success.activations.map((a) => ({ ...a, lp_click_id: "synthetic-marker" })) },
    { consoleErrors: -1 },
    { consoleErrors: 0.5 },
    { consoleErrors: 100001 },
  ])
    assert.throws(() => evidence(JSON.stringify({ ...success, ...change })));
});

async function privateDirectory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "sentinela-captures-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("screenshot strips private metadata, creates an owner-only file and refuses overwrite", async (t) => {
  const dir = await privateDirectory(t);
  const image = png(390, 844);
  assert.ok(image.includes("comment\0private"));
  const save = () =>
    screenshot(
      Readable.from([image.subarray(0, 5), image.subarray(5)]),
      "mobile",
      dir,
      "mobile-home.png",
    );
  const path = join(dir, await save());
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const saved = await readFile(path);
  assert.ok(!saved.includes("private"));
  assert.ok(!saved.includes("tEXt"));
  assert.ok(saved.includes("IDAT"));
  await assert.rejects(save(), { code: "EEXIST" });
  assert.deepEqual(await readFile(path), saved);
});

test("screenshot rejects invalid, oversized or mismatched PNGs without persisting partial files", async (t) => {
  const dir = await privateDirectory(t);
  const image = png(390, 844);
  const badCrc = Buffer.from(image);
  badCrc.writeUInt32BE(0, 29);
  await assert.rejects(screenshot(null, "mobile", dir, "missing.png"), /Missing capture/);
  await assert.rejects(
    screenshot(Readable.from([image, Buffer.alloc(6 * 1024 * 1024)]), "mobile", dir, "large.png"),
    /Oversize capture/,
  );
  const badCompression = Buffer.from(image);
  badCompression[26] = 42;
  badCompression.writeUInt32BE(crc32(badCompression.subarray(12, 29)), 29);
  const badPixels = Buffer.from(image);
  const idat = image.indexOf("IDAT");
  const end = idat + 4 + image.readUInt32BE(idat - 4);
  badPixels.write("synthetic-marker", idat + 4);
  badPixels.writeUInt32BE(crc32(badPixels.subarray(idat, end)), end);
  for (const chunks of [
    [badCompression],
    [badPixels],
    [Buffer.from("synthetic-marker")],
    [badCrc],
    [png(1440, 900)],
    [image.subarray(0, -1)],
    [image, Buffer.from("synthetic-marker")],
  ]) {
    await assert.rejects(screenshot(Readable.from(chunks), "mobile", dir, "invalid.png"));
  }
  assert.deepEqual(await readdir(dir), []);
});
