import { readFile } from "node:fs/promises";
import { join } from "node:path/posix";
import {
  CHROMIUM_SYSTEM_DEPS,
  installAgentBrowserInVercelSandbox,
  runAgentBrowserCommand,
  type VercelSandboxSession,
} from "@agent-browser/sandbox/vercel";
import type { CommandFinished, Session } from "@vercel/sandbox";
import type { Scenario } from "../index/profiles.ts";
import { type Device, evidence, screenshot, viewports } from "./evidence.ts";
import { collectGoal, type Target, unavailable } from "./goal.ts";
import type { inputs } from "./inputs.ts";

type Bundle = ReturnType<typeof inputs>;
export const agentBrowser = "0.45.1";
export const playwright = "1.65.1";
export const image = "vercel/sandbox/node:al-26";
const fixture = {
  CLUB_OFFER_MODE: "fixture",
  ASTRO_TELEMETRY_DISABLED: "1",
  PUBLIC_POSTHOG_KEY: "fixture",
  PUBLIC_SITE_ENVIRONMENT: "preview",
  CI: "1",
  PORT: "4321",
};
const browserCache = (vm: Session) => ({
  PLAYWRIGHT_BROWSERS_PATH: join(vm.cwd, "tools", "browsers"),
});
const browserEnv = (vm: Session) => ({
  AGENT_BROWSER_EXECUTABLE_PATH: join(vm.cwd, "tools", "chrome", "chrome-headless-shell"),
});

// Foreground SDK commands buffer all output, including untrusted build logs.
async function exec(
  vm: Session,
  options: {
    cmd: string;
    args: string[];
    signal: AbortSignal;
    timeoutMs: number;
    cwd?: string;
    env?: Record<string, string>;
  },
) {
  const command = await vm.runCommand({ ...options, detached: true });
  return command.wait({ signal: options.signal });
}
const limited = async (result: CommandFinished, signal: AbortSignal) => {
  let output = "";
  let bytes = 0;
  for await (const { stream, data } of result.logs({ signal })) {
    bytes += Buffer.byteLength(data);
    if (bytes > 16384) throw Error("Unexpected output size");
    if (stream === "stdout") output += data;
  }
  return output;
};

// Bind the helper to this single session (never auto-resume a stopped Sandbox).
function browser(vm: Session, signal: AbortSignal, installing?: Progress): VercelSandboxSession {
  return {
    async runCommand(cmd, args) {
      installing?.(cmd === "sh" ? "system-packages" : "agent-browser-install");
      const result = await exec(vm, {
        cmd,
        args: [...args],
        signal,
        ...(installing ? {} : { env: browserEnv(vm) }),
        timeoutMs: installing ? 180000 : 30000,
      });
      if (installing) requireSuccess(result);
      return {
        exitCode: result.exitCode,
        stderr: async () => "",
        stdout: async () =>
          cmd === "agent-browser" && args.includes("--json") ? limited(result, signal) : "",
      };
    },
    async stop() {
      throw Error("Managed by orchestrator");
    },
    async snapshot() {
      throw Error("Managed by orchestrator");
    },
  };
}
export type Progress = (stage: string) => void;
export class CommandFailure extends Error {
  readonly code: number | undefined;

  constructor(code: number) {
    super("Sandbox command failed");
    if (Number.isInteger(code) && code > 0 && code <= 255) this.code = code;
  }
}

function requireSuccess(result: CommandFinished) {
  if (result.exitCode !== 0) throw new CommandFailure(result.exitCode);
  return result;
}

export async function bootstrap(
  vm: Session,
  bundle: Bundle,
  signal: AbortSignal,
  progress: Progress,
) {
  progress("node-version");
  const tools = browser(vm, signal);
  const version = await limited(
    requireSuccess(await exec(vm, { cmd: "node", args: ["-v"], signal, timeoutMs: 10000 })),
    signal,
  );
  if (!/^v26\.\d+\.\d+$/.test(version.trim())) throw Error("Unexpected runtime");
  await installAgentBrowserInVercelSandbox(browser(vm, signal, progress), {
    installSpec: `agent-browser@${agentBrowser}`,
    installBrowser: false,
    systemDependencies: [...CHROMIUM_SYSTEM_DEPS, "dejavu-sans-fonts"],
  });
  const setup = async (cmd: string, args: string[], cwd = vm.cwd) =>
    requireSuccess(await exec(vm, { cmd, args, cwd, signal, timeoutMs: 240000 }));
  // This image can start at /. npm needs a named project, not the filesystem root.
  const project = join(vm.cwd, "tools");
  progress("playwright-project");
  await setup("node", [
    "-e",
    `const fs=require("node:fs");fs.mkdirSync("tools");fs.writeFileSync("tools/package.json",'{"name":"javito-qa","private":true}',{flag:"wx"})`,
  ]);
  progress("playwright-install");
  await setup(
    "npm",
    [
      "install",
      "--prefix",
      project,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      `playwright@${playwright}`,
    ],
    project,
  );
  progress("playwright-chromium");
  // Full Chrome starts extra pages and workers on this image. Share the pinned
  // headless shell with Playwright rather than weakening the clean-context check.
  requireSuccess(
    await exec(vm, {
      cmd: "node_modules/.bin/playwright",
      args: ["install", "--only-shell", "chromium"],
      cwd: project,
      env: browserCache(vm),
      signal,
      timeoutMs: 240000,
    }),
  );
  progress("browser-path");
  await setup(
    "node",
    [
      "-e",
      `const fs=require("node:fs");
    const shells=fs.globSync("browsers/chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell");
    if(shells.length!==1) process.exit(1);
    fs.accessSync(shells[0],fs.constants.X_OK);
    fs.symlinkSync(require("node:path").dirname(shells[0]),"chrome","dir")`,
    ],
    project,
  );
  progress("browser-open");
  await runAgentBrowserCommand(tools, ["open", "about:blank"]);
  progress("browser-version");
  const ua = await runAgentBrowserCommand<{ data?: { result?: string } }>(tools, [
    "eval",
    "navigator.userAgent",
  ]);
  const chrome = ua.json?.data?.result?.match(/Chrome\/(\d+\.\d+\.\d+\.\d+)/)?.[1];
  if (!chrome) throw Error("Chrome unavailable");
  progress("browser-close");
  await runAgentBrowserCommand(tools, ["close"]);
  progress("registry-policy");
  await vm.update({ networkPolicy: { allow: ["registry.npmjs.org"] } }, { signal });
  const policy = vm.networkPolicy;
  if (!policy || typeof policy === "string" || policy.subnets?.allow?.length)
    throw Error("Registry isolation unavailable");
  const domains = Array.isArray(policy.allow) ? policy.allow : Object.keys(policy.allow ?? {});
  if (domains.length !== 1 || domains[0] !== "registry.npmjs.org")
    throw Error("Registry isolation unavailable");
  progress("dependency-transfer");
  // Never reuse image files such as landing/.npmrc. Archives create their own parents.
  await setup("mkdir", ["landing"]);
  await vm.writeFiles(
    bundle.dependencies.map((f) => ({ ...f, path: `landing/${f.path}` })),
    { signal },
  );
  progress("dependency-install");
  await setup(
    "npm",
    [
      "ci",
      "--ignore-scripts",
      "--registry=https://registry.npmjs.org/",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=1",
    ],
    join(vm.cwd, "landing"),
  );
  progress("offline-policy");
  await vm.update({ networkPolicy: "deny-all" }, { signal });
  if (vm.networkPolicy !== "deny-all") throw Error("Policy unavailable");
  progress("snapshot");
  const snapshot = await vm.snapshot({ signal, expiration: 24 * 60 * 60 * 1000 });
  if (snapshot.status !== "created") throw Error("Snapshot unavailable");
  return {
    snapshot,
    versions: {
      image,
      node: version.trim(),
      chrome,
      agentBrowser,
      playwright,
      lock: bundle.lockDigest,
    },
  };
}

const ready = `for(let n=0;n<40;n++){
 try{const r=await fetch("http://127.0.0.1:4321/",{signal:AbortSignal.timeout(500),redirect:"error"});if(r.status===200)process.exit(0)}catch{}
 await new Promise(r=>setTimeout(r,200))
}process.exit(1)`;

async function viewport(
  vm: Session,
  signal: AbortSignal,
  dir: string,
  device: Device,
  scenario: Scenario,
) {
  const tools = browser(vm, signal);
  try {
    await runAgentBrowserCommand(tools, ["open", "about:blank"]);
    const result = await runAgentBrowserCommand<{ data?: { cdpUrl?: string } }>(tools, [
      "get",
      "cdp-url",
    ]);
    const endpoint = result.json?.data?.cdpUrl;
    if (
      !endpoint ||
      !/^ws:\/\/127\.0\.0\.1:\d{1,5}\/devtools\/browser\/[\da-f-]{36}$/.test(endpoint)
    )
      throw Error("Unexpected CDP address");
    const cmd = requireSuccess(
      await exec(vm, {
        cmd: "node",
        args: ["qa-driver.mjs", endpoint, device, "4321", scenario],
        cwd: join(vm.cwd, "tools", device),
        env: browserEnv(vm),
        signal,
        timeoutMs: 120000,
      }),
    );
    const report = evidence(await limited(cmd, signal));
    const images: string[] = [];
    async function copy(page: (typeof report.captures)[number] | "failure") {
      const file = await vm.readFile({ path: `tools/${device}/${page}.png` }, { signal });
      images.push(await screenshot(file, device, dir, `${device}-${page}.png`));
    }
    for (const page of report.captures) await copy(page);
    if (report.failureCapture) {
      try {
        await copy(report.failureCapture);
      } catch {
        // Missing or invalid optional pixels cannot erase a recorded failure.
        signal.throwIfAborted();
        delete report.failureCapture;
      }
    }
    return { device, viewport: viewports[device], ...report, images };
  } finally {
    if (!signal.aborted) await runAgentBrowserCommand(tools, ["close"]);
  }
}

export async function exercise(
  vm: Session,
  bundle: Bundle,
  dir: string,
  signal: AbortSignal,
  progress: Progress,
  frozenDriver?: Buffer,
  scenario: Scenario = "club-offer",
  target?: Target,
) {
  if (vm.networkPolicy !== "deny-all" || vm.routes.length) throw Error("Unsafe sandbox");
  progress("transfer");
  const driver = frozenDriver ?? (await readFile("scripts/qa-driver.mjs"));
  await vm.writeFiles(
    [
      ...bundle.files.map((f) => ({ ...f, path: `landing/${f.path}` })),
      ...Object.keys(viewports).map((device) => ({
        path: `tools/${device}/qa-driver.mjs`,
        content: driver,
      })),
      ...(target
        ? Object.keys(viewports).flatMap((device) => [
            { path: `tools/${device}/qa-goal.mjs`, content: target.driver },
            {
              path: `tools/${device}/goal.json`,
              content: Buffer.from(JSON.stringify(target.plan)),
            },
          ])
        : []),
    ],
    { signal },
  );
  const cwd = join(vm.cwd, "landing");
  const run = (cmd: string, args: string[], timeoutMs = 150000) =>
    exec(vm, { cmd, args, cwd, env: { ...fixture, ...browserCache(vm) }, signal, timeoutMs });
  const checks: Record<string, "pass" | "nonzero"> = {};
  async function check(name: string, cmd: string, args: string[]) {
    progress(name);
    checks[name] = (await run(cmd, args)).exitCode === 0 ? "pass" : "nonzero";
  }
  progress("build");
  requireSuccess(await run("npm", ["run", "build"], 240000));
  await check("vitest", "node_modules/.bin/vitest", ["run", "tests/landing", "tests/analytics"]);
  await check("artifact", "node_modules/.bin/tsx", ["scripts/ci/audit-artifact.ts"]);
  await check("budget", "node_modules/.bin/tsx", ["scripts/ci/bundle-budget.ts"]);
  await check("playwright", "node_modules/.bin/playwright", [
    "test",
    "tests/landing/e2e/landing.spec.ts",
    "tests/analytics/e2e/consent.spec.ts",
    "--retries=0",
    "--reporter=line",
  ]);
  progress("serve");
  await vm.runCommand({
    cmd: "node",
    args: ["scripts/serve.mjs"],
    cwd,
    env: fixture,
    signal,
    detached: true,
  });
  requireSuccess(await run("node", ["--input-type=module", "-e", ready], 30000));
  const results = [];
  for (const device of ["desktop", "mobile"] as const) {
    progress(device);
    try {
      results.push(await viewport(vm, signal, dir, device, scenario));
    } catch {
      signal.throwIfAborted();
      results.push({
        device,
        viewport: viewports[device],
        status: "inconclusive" as const,
        reason: "Browser or evidence unavailable",
      });
    }
  }
  const extra = [];
  if (target) {
    for (const device of ["desktop", "mobile"] as const) {
      progress(`goal-${device}`);
      try {
        const command = requireSuccess(
          await exec(vm, {
            cmd: "node",
            args: ["qa-goal.mjs", device],
            cwd: join(vm.cwd, "tools", device),
            env: { ...browserCache(vm), ...browserEnv(vm) },
            signal,
            timeoutMs: 100000,
          }),
        );
        extra.push(
          await collectGoal(target.plan, await limited(command, signal), device, dir, (name) =>
            vm.readFile({ path: `tools/${device}/${name}` }, { signal }),
          ),
        );
        signal.throwIfAborted();
      } catch {
        signal.throwIfAborted();
        extra.push(unavailable());
      }
    }
  }
  const status = results.some((r) => r.status === "fail")
    ? "fail"
    : results.every((r) => r.status === "pass") && Object.values(checks).every((c) => c === "pass")
      ? "pass"
      : "inconclusive";
  return { status, build: "pass" as const, checks, results, ...(target && { extra }) };
}
