import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { mock, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Session } from "@vercel/sandbox";
import { evidence } from "../src/qa/evidence.ts";
import { exercise } from "../src/qa/sandbox.ts";
import { png, provider, success } from "./qa-provider.ts";

const driver = fileURLToPath(new URL("../scripts/qa-driver.mjs", import.meta.url));
const endpoint = "ws://127.0.0.1:4321/devtools/browser/00000000-0000-0000-0000-000000000000";

// Run the actual driver with no network or child-process permission. Nothing
// from a browser error, selector or page should become part of the JSON.
if (process.argv[1] === driver) {
  const fault = process.env.FAULT;
  let url = "about:blank";
  const timeout = () => {
    throw Object.assign(Error("private-marker"), { name: "TimeoutError" });
  };
  const page = {
    url: () => url,
    goto(home: string) {
      url = home;
      return Promise.resolve({ ok: () => true });
    },
    emulateMedia() {},
    evaluate: () => null,
    locator(selector: string) {
      return {
        selector,
        count: () => 2,
        isVisible: () => true,
        innerText: () => "Começar Agora",
        async getAttribute(key: string) {
          if (fault === "offsite") {
            url = "https://example.invalid/private-marker";
            timeout();
          }
          if (selector === "a.hero-cta")
            return fault === "hero" || fault === "capture" ? timeout() : "#preco";
          if (fault === "offer" && selector.includes("landing_offer")) timeout();
          return key === "href"
            ? `https://app.kipperacademy.com.br/fazer-parte-do-clube?oferta=${"f".repeat(64)}`
            : "_blank";
        },
        async evaluate() {
          timeout();
        },
      };
    },
    getByText: (pattern: RegExp) => pattern,
    async screenshot({ mask }: { mask: [{ selector: string }, RegExp] }) {
      if (fault === "capture" || fault === "screenshot") timeout();
      if (!mask[0].selector.includes("[data-private]") || !mask[1].test("private@example.invalid"))
        throw Error();
      return png(1440, 900);
    },
  };
  const context = {
    pages: () => [page],
    serviceWorkers: () => [],
    setDefaultTimeout() {},
    on() {},
    routeWebSocket() {},
    route() {},
    addInitScript() {},
    newCDPSession: () => ({ send() {} }),
  };
  const browser = { isConnected: () => true, contexts: () => [context], async close() {} };
  mock.module("playwright", { exports: { chromium: { connectOverCDP: () => browser } } });
} else {
  function run(t: TestContext, fault: string) {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "sentinela-driver-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const result = spawnSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${cwd}`,
        `--allow-fs-write=${cwd}`,
        ...["src", "test", "scripts/qa-driver.mjs", "node_modules", "package.json"].map(
          (path) => `--allow-fs-read=${join(import.meta.dirname, "..", path)}`,
        ),
        "--experimental-test-module-mocks",
        "--import",
        import.meta.url,
        driver,
        endpoint,
        "desktop",
      ],
      { cwd, timeout: 10000, encoding: "utf8", env: { HOME: cwd, FAULT: fault } },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /private-marker|example\.invalid|landing_offer|hero-cta/,
    );
    return { cwd, report: evidence(result.stdout) };
  }

  test("qa-driver saves a separate masked failure capture before and after the first checkpoint", (t) => {
    for (const [fault, operation] of [
      ["hero", "hero-link"],
      ["offer", "offer-link"],
      ["pricing", "hero-reachability"],
    ] as const) {
      const { cwd, report } = run(t, fault);
      assert.equal(report.invariant, "interaction");
      assert.equal(report.interaction, operation);
      assert.equal(report.failureCapture, "failure");
      assert.deepEqual(report.steps, fault === "pricing" ? ["home"] : []);
      assert.deepEqual(report.captures, report.steps);
      assert.equal(statSync(join(cwd, "failure.png")).mode & 0o777, 0o600);
    }
  });

  test("qa-driver does not replace an action timeout with a capture error or blame setup on the page", (t) => {
    for (const fault of ["capture", "offsite", "screenshot"]) {
      const { report, cwd } = run(t, fault);
      assert.deepEqual(readdirSync(cwd), []);
      assert.equal(report.failureCapture, undefined);
      assert.equal(report.interaction, fault === "screenshot" ? undefined : "hero-link");
      assert.equal(report.invariant, fault === "screenshot" ? "infrastructure" : "interaction");
      assert.equal(report.startup, fault === "screenshot" ? "screenshot" : undefined);
    }
  });

  async function session(t: TestContext, report: unknown) {
    const vm = (await provider().create({ networkPolicy: "deny-all" })).currentSession();
    const command = vm.runCommand.bind(vm);
    t.mock.method(vm, "runCommand", (opts: Parameters<typeof command>[0]) => {
      if (opts.args[0] !== "qa-driver.mjs") return command(opts);
      assert.deepEqual(opts.args.slice(3), ["4321", "legacy-entry"]);
      return {
        wait: () => ({
          exitCode: 0,
          async *logs() {
            yield { stream: "stdout", data: JSON.stringify(report) };
          },
        }),
      };
    });
    return vm;
  }

  function exerciseDriver(vm: Awaited<ReturnType<typeof session>>, cwd: string) {
    return exercise(
      vm as unknown as Session,
      { files: [], dependencies: [], lockDigest: "fixture" },
      cwd,
      new AbortController().signal,
      () => {},
      Buffer.from("// synthetic"),
      "legacy-entry",
    );
  }

  test("exercise downloads a private viewport PNG for every completed smoke step", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "sentinela-captures-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const captures = success.steps.with(1, "price");
    const vm = await session(t, { ...success, captures });
    const read = t.mock.method(vm, "readFile");
    const result = await exerciseDriver(vm, cwd);
    assert.equal(result.status, "pass");
    assert.deepEqual(
      read.mock.calls.map(({ arguments: [file] }) => file?.path),
      ["desktop", "mobile"].flatMap((device) =>
        captures.map((name) => `tools/${device}/${name}.png`),
      ),
    );
    for (const row of result.results) {
      assert.ok("images" in row);
      assert.deepEqual(
        row.images,
        captures.map((name) => `${row.device}-${name}.png`),
      );
      for (const name of row.images) {
        assert.equal(statSync(join(cwd, name)).mode & 0o777, 0o600);
        assert.ok(!readFileSync(join(cwd, name)).includes("private"));
      }
    }
  });

  test("exercise validates failure PNGs privately and keeps the failure if optional pixels are invalid", async (t) => {
    const { cwd, report } = run(t, "hero");
    const vm = await session(t, report);
    const read = t.mock.method(vm, "readFile", () =>
      Readable.from([readFileSync(join(cwd, "failure.png"))]),
    );
    const result = await exerciseDriver(vm, cwd);
    assert.deepEqual(
      read.mock.calls.map(({ arguments: [file] }) => file?.path),
      ["tools/desktop/failure.png", "tools/mobile/failure.png"],
    );
    assert.deepEqual(
      result.results.map((r) => r.status),
      ["fail", "fail"],
    );
    const [desktop, mobile] = result.results;
    assert.ok(desktop && "images" in desktop && mobile && "images" in mobile);
    assert.deepEqual(desktop.images, ["desktop-failure.png"]);
    assert.equal(desktop.failureCapture, "failure");
    assert.ok(!readFileSync(join(cwd, "desktop-failure.png")).includes("private"));
    assert.deepEqual(mobile.images, []);
    assert.equal(mobile.failureCapture, undefined);
    assert.equal(mobile.interaction, "hero-link");
  });
}
