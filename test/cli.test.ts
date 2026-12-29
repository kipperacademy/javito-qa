import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("only --embed requires a Gateway key from the local .env", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "javito-gateway-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      env: { AI_GATEWAY_API_KEY: "shell-marker" },
    });
  const path = join(cwd, ".env");
  writeFileSync(
    path,
    'OPENAI_API_KEY=old-marker\nVERCEL_TOKEN=token-marker\nAI_GATEWAY_API_KEY=" "',
  );
  for (const args of [["index"], ["search", "a".repeat(40), "checkout"]]) {
    const failed = run(...args, "--embed");
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /AI_GATEWAY_API_KEY.*local .env.*omit --embed/);
    assert.doesNotMatch(failed.stdout + failed.stderr, /marker/);
    // Without --embed the CLI proceeds directly to database configuration.
    assert.match(run(...args).stderr, /SENTINELA_ADMIN_PASSWORD/);
  }
  writeFileSync(path, "AI_GATEWAY_API_KEY=local-marker");
  assert.match(run("index", "--embed").stderr, /SENTINELA_ADMIN_PASSWORD/);
});

test("setup preserves incomplete config; validation explains how to retry without leaking values", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "javito-config-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync(".env.example", join(cwd, ".env.example"));
  const path = join(cwd, ".env");
  const bad = "SENTINELA_ADMIN_PASSWORD=invalid-secret\n";
  writeFileSync(path, bad);
  const run = (file: string, ...args: string[]) =>
    spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], {
      cwd,
      encoding: "utf8",
      env: {},
    });
  assert.equal(run("../scripts/setup.mjs").status, 0);
  assert.equal(readFileSync(path, "utf8"), bad);
  const failed = run("../src/cli.ts", "validate");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /SENTINELA_ADMIN_PASSWORD.*64 lowercase hexadecimal.*restore/);
  assert.doesNotMatch(failed.stdout + failed.stderr, /invalid-secret/);
  rmSync(path);
  assert.equal(run("../scripts/setup.mjs").status, 0);
  const valid = run("../src/cli.ts", "validate");
  assert.equal(valid.status, 0);
  assert.match(valid.stdout, /npm run db:up/);
});
