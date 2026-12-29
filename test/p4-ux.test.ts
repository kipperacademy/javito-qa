import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const usage =
  "Usage: npm run qa -- origin/main|TARGET_SHA HEAD_SHA [--live PR_NUMBER]. Use full 40-character lowercase commit SHAs. Use origin/main only for local preflight without --live.";
const prError = `Expected --live and a positive PR_NUMBER (1–2147483647). ${usage}`;

test("qa CLI rejects invalid fields before setup and names missing local credentials without echoing values", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "sentinela-qa-cli-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cli = join(root, "src/cli.ts");
  // Invalid invocations must stop before planning or provisioning. Keep both offline.
  const mock = `import { registerHooks } from "node:module";
    registerHooks({ resolve(name, context, next) {
      if (name === "@vercel/sandbox") return {shortCircuit:true, url:"data:text/javascript,export const Sandbox = {}"};
      if (name === "../index/commands.ts") return {shortCircuit:true, url:"data:text/javascript,export const prepare = null"};
      return next(name, context);
    }});`;
  const fields = ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"];
  const env = Object.fromEntries(fields.map((key) => [key, "ignored-shell-marker"]));
  function reject(args: string[], message: string) {
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${cwd}`,
        `--allow-fs-read=${join(root, "src")}`,
        `--allow-fs-read=${join(root, "package.json")}`,
        `--allow-fs-read=${join(root, "node_modules")}`,
        `--import=data:text/javascript,${encodeURIComponent(mock)}`,
        cli,
        "qa",
        ...args,
      ],
      { cwd, encoding: "utf8", env },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, `${message}\n`);
  }
  const head = "a".repeat(40);
  const pair = ["b".repeat(40), head];
  reject(["private-marker", head], `Invalid TARGET_SHA. ${usage}`);
  reject(["origin/main", head.toUpperCase()], `Invalid HEAD_SHA. ${usage}`);
  reject([...pair, "--live"], prError);
  reject([...pair, "--live", "0"], prError);
  reject([...pair, "--live", "2147483648"], prError);
  reject([...pair, "--live", "42", "extra"], prError);
  reject(
    ["origin/main", head, "--live", "42"],
    "Live QA requires a pinned TARGET_SHA. Run preflight without --live and review the printed head and merge base before transfer.",
  );
  const live = [...pair, "--live", "2147483647"];
  reject(live, "Cannot read .env. Check permissions or run npm run setup on a new install.");
  copyFileSync(".env.example", join(cwd, ".env.example"));
  const setup = fileURLToPath(new URL("../scripts/setup.mjs", import.meta.url));
  const created = spawnSync(process.execPath, [setup], { cwd, encoding: "utf8", env: {} });
  assert.equal(created.status, 0);
  assert.equal(created.stdout, "Created .env.\n");
  for (const field of fields) {
    reject(
      live,
      `Check ${field} in the local .env. Set VERCEL_TOKEN, VERCEL_ORG_ID and VERCEL_PROJECT_ID before --live.`,
    );
    appendFileSync(join(cwd, ".env"), `\n${field}=fixture-marker\n`);
  }
});
