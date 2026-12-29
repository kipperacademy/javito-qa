// Local control uses only a built-in synthetic site, never a PR or a user URL.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { evidence, screenshot, viewports } from "../src/qa/evidence.ts";
import { fixture } from "./qa-fixture.mjs";

async function main() {
  process.umask(0o077);
  const fault = process.argv[2] ?? "none";
  if (
    ![
      "none",
      "early",
      "reuse",
      "loader",
      "price",
      "premature",
      "gesture",
      "revoked",
      "legacy",
      "legacy-revoked",
      "legacy-price",
    ].includes(fault) ||
    process.argv.length > 3
  )
    throw Error();
  const exe = process.env.AGENT_BROWSER_EXECUTABLE_PATH || chromium.executablePath();
  if (!existsSync(exe)) throw Error();
  const dir = await mkdtemp(join(tmpdir(), "sentinela-fixture-"));
  const server = fixture(fault);
  server.listen(0, "127.0.0.1");
  const results = [];
  try {
    await once(server, "listening");
    const port = String(server.address().port);
    for (const device of Object.keys(viewports)) {
      const cwd = join(dir, device);
      await mkdir(cwd, { mode: 0o700 });
      const env = {
        HOME: cwd,
        PATH: resolve("node_modules/.bin") + delimiter + process.env.PATH,
        AGENT_BROWSER_EXECUTABLE_PATH: exe,
        AGENT_BROWSER_SOCKET_DIR: dir,
        AGENT_BROWSER_SESSION: device,
      };
      const run = (cmd, args) =>
        promisify(execFile)(cmd, args, { env, cwd, timeout: 120000, maxBuffer: 16384 });
      const cli = async (...args) =>
        JSON.parse((await run("agent-browser", [...args, "--json"])).stdout).data;
      try {
        await cli("open", "about:blank");
        const endpoint = (await cli("get", "cdp-url")).cdpUrl;
        const driver = await run(process.execPath, [
          resolve("scripts/qa-driver.mjs"),
          endpoint,
          device,
          port,
          fault.startsWith("legacy") ? "legacy-entry" : "club-offer",
        ]);
        const result = evidence(driver.stdout);
        const images = [];
        async function copy(page) {
          const file = createReadStream(join(cwd, `${page}.png`));
          images.push(await screenshot(file, device, dir, `${device}-${page}.png`));
        }
        for (const page of result.captures) await copy(page);
        if (result.failureCapture) {
          try {
            await copy(result.failureCapture);
          } catch {
            delete result.failureCapture;
          }
        }
        results.push({ device, viewport: viewports[device], ...result, images });
      } finally {
        await cli("close");
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
  const output = JSON.stringify(
    { site: "synthetic, not landing or Vercel", fault, dir, results },
    null,
    2,
  );
  await writeFile(join(dir, "report.json"), output, { mode: 0o600 });
  console.log(output);
  if (results.some((r) => r.status !== "pass")) process.exitCode = 2;
}
main().catch(() => {
  console.error(
    "Synthetic QA unavailable. Run npm ci and npx playwright install chromium, or set AGENT_BROWSER_EXECUTABLE_PATH to a trusted Chrome executable. Usage: npm run qa:fixture [-- early|reuse|loader|price|premature|gesture|revoked|legacy|legacy-revoked|legacy-price]",
  );
  process.exitCode = 1;
});
