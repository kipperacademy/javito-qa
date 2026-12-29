import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { SetupError } from "../src/config.ts";
import { browser } from "../src/review/browser.ts";
import { sample } from "./review-sample.ts";

const pins = { pr: 42, target: "a".repeat(40), base: "b".repeat(40), head: "c".repeat(40) };
const secret = "private-marker";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "review-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "report.json");
  return {
    dir,
    file,
    summarize(value: unknown, equivalent?: () => string | undefined) {
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
      return browser(file, pins, equivalent);
    },
  };
}

function rejected(fn: () => unknown, field: string) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SetupError);
    assert.ok(error.message.includes(field), error.message);
    assert.match(error.message, /expected .+qa --live.+retry/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
}

function comparison() {
  const report = sample(pins);
  const { headRun } = report;
  const [desktop, mobile] = headRun.results;
  assert.ok(desktop && mobile);
  const failed = {
    ...desktop,
    status: "fail",
    steps: ["home"],
    stoppedAt: "pricing",
    invariant: "fixture-price",
    activations: [],
    network: { blocked: 0, collector: 0, failedCollector: 0, checkout: 0 },
  };
  const attempt = "33333333-3333-4333-8333-333333333333";
  return {
    ...report,
    status: "fail",
    headRun: { ...headRun, status: "fail", results: [failed, mobile] },
    baseRun: {
      ...headRun,
      sha: pins.base,
      attempt,
      name: `jv-${attempt.replaceAll("-", "")}`,
      folder: `${report.dir}/base-${pins.base}`,
    },
  };
}

test("browser projects live F01–F03 observations, never report prose, paths or screenshots", (t) => {
  const { summarize } = temp(t);
  const report = sample(pins);
  const expected = summarize(report);
  assert.equal(expected.status, "pass");
  assert.deepEqual(expected.flows, ["F01", "F02", "F03"]);
  assert.ok(expected.infrastructure.head && "checks" in expected.infrastructure.head);
  assert.deepEqual(expected.infrastructure.head.checks, report.headRun.checks);
  assert.equal(expected.base, undefined);
  const desktop = expected.head?.results[0];
  assert.ok(desktop && "network" in desktop);
  assert.deepEqual(desktop.steps, report.headRun.results[0]?.steps);
  assert.equal(desktop.network.checkout, 6);
  assert.equal(desktop.consoleErrors, 1);
  assert.match(expected.limitations.join(" "), /Untrusted.+not proof/);
  assert.doesNotMatch(
    JSON.stringify(expected),
    /\.png|images|captures|private|folder|attempt|\.json|jv-/,
  );
  assert.deepEqual(
    summarize({
      ...report,
      next: secret,
      planCommand: secret,
      dir: secret,
      skipped: ["F22"],
      flows: report.flows.map((flow) => ({ ...flow, expected: secret, missingAnchors: [secret] })),
      headRun: {
        ...report.headRun,
        folder: secret,
        checks: { ...report.headRun.checks, [secret]: "nonzero" },
        results: report.headRun.results.map((r) => ({
          ...r,
          images: [secret, secret],
          url: secret,
        })),
      },
    }),
    expected,
  );
});

test("browser requires a clean passing base for suspicion, not just a failed head", (t) => {
  const { summarize } = temp(t);
  const report = comparison();
  assert.equal(summarize(report).status, "inconclusive");
  assert.equal(summarize(report, () => undefined).status, "inconclusive");
  const mismatch = { ...report, versions: { ...report.versions, lock: "a".repeat(64) } };
  assert.equal(summarize(mismatch, () => report.versions.lock).status, "inconclusive");
  assert.throws(
    () =>
      summarize(report, () => {
        throw new Error("git timeout");
      }),
    /git timeout/,
  );
  const summary = summarize(report, () => report.versions.lock);
  assert.equal(summary.status, "suspected");
  assert.equal(summary.base?.status, "pass");
  const failed = summary.head?.results[0];
  assert.ok(failed && "invariant" in failed);
  assert.equal(failed.stoppedAt, "pricing");
  assert.equal(failed.invariant, "fixture-price");
  const { headRun, baseRun } = report;
  for (const patch of [
    { baseRun: { status: "not run", reason: "Equivalent base inputs unavailable" } },
    { baseRun: { ...baseRun, status: "fail", results: headRun.results } },
    { status: "inconclusive", cleanup: false },
    { status: "inconclusive", cleanup: false, baseRun: { ...baseRun, cleanup: false } },
    { headRun: { ...headRun, checks: { ...headRun.checks, vitest: "nonzero" } } },
  ])
    assert.equal(
      summarize({ ...report, ...patch }, () => assert.fail("unexpected dependency check")).status,
      "inconclusive",
    );
});

test("browser rejects failure evidence impossible at the driver's stopped step", (t) => {
  const { summarize } = temp(t);
  const report = comparison();
  const { headRun } = report;
  const [failed, mobile] = headRun.results;
  const priceMissing = { captures: ["home"], images: ["desktop-home.png"] };
  const check = (change: object) =>
    summarize(
      {
        ...report,
        headRun: { ...headRun, results: [{ ...failed, ...change }, mobile] },
      },
      () => report.versions.lock,
    );
  const full = report.baseRun.results[0];
  assert.ok(full);
  const revoked = {
    steps: full.steps.slice(0, 6),
    stoppedAt: "revoked",
    invariant: "consent",
    activations: full.activations.slice(0, 5),
    network: { checkout: 5, collector: 4, failedCollector: 2, blocked: 0 },
  };
  const outage = {
    ...revoked,
    steps: full.steps.slice(0, 5),
    stoppedAt: "collector-failure",
    invariant: "blocked-request",
    network: { checkout: 5, collector: 3, failedCollector: 0, blocked: 1 },
  };
  for (const [stop, invariant, minimum] of [
    [outage, "tracking-without-consent", 3],
    [revoked, "collector", 4],
    [revoked, "tracking-without-consent", 4],
  ] as const) {
    const attempt = (collector: number): ReturnType<typeof check> =>
      check({
        ...stop,
        invariant,
        activations: invariant === "collector" ? full.activations : stop.activations,
        network: {
          checkout: invariant === "collector" ? 6 : 5,
          collector,
          failedCollector: Number(stop === revoked),
          blocked: 0,
        },
      });
    rejected(() => attempt(minimum - 1), "headRun.results");
    assert.equal(attempt(minimum).status, "suspected");
  }
  rejected(() => check(outage), "headRun.results");
  assert.equal(
    check({ ...outage, network: { ...outage.network, failedCollector: 1 } }).status,
    "suspected",
  );
  rejected(() => check(revoked), "headRun.results");
  assert.equal(
    check({ ...revoked, network: { ...revoked.network, failedCollector: 1 } }).status,
    "suspected",
  );
  // Pricing checks the hero before taking the price capture, then inspects the fixture price.
  rejected(() => check(priceMissing), "headRun.results");
  assert.equal(check({ ...priceMissing, invariant: "hero" }).status, "suspected");
  for (const change of [
    { network: { collector: 1, failedCollector: 0, checkout: 0, blocked: 0 } },
    { invariant: "hero" },
    { invariant: "consent" },
    { invariant: "click-id" },
    { invariant: "original-page" },
    { invariant: "fixture-offer" },
    { invariant: "blocked-request" },
    { steps: ["home", "pricing"], stoppedAt: "undecided" },
    { steps: [], stoppedAt: "home", original: null, captures: [], images: [] },
  ])
    rejected(() => check(change), "headRun.results");
});

test("browser projects only the timed-out interaction and never credits a failure image", (t) => {
  const { summarize } = temp(t);
  const report = comparison();
  const { headRun } = report;
  const [desktop, mobile] = headRun.results;
  const check = (change: object) =>
    summarize(
      { ...report, headRun: { ...headRun, results: [{ ...desktop, ...change }, mobile] } },
      () => report.versions.lock,
    );
  const home = {
    steps: [],
    stoppedAt: "home",
    original: null,
    invariant: "interaction",
    interaction: "hero-link",
    failureCapture: "failure",
    captures: [],
    images: ["desktop-failure.png"],
  };
  const summary = check(home);
  const result = summary.head?.results[0];
  assert.ok(result && "interaction" in result);
  assert.equal(result.interaction, "hero-link");
  assert.deepEqual(result.steps, []);
  assert.doesNotMatch(JSON.stringify(summary), /\.png|images|captures|failureCapture/);
  assert.equal(
    check({ ...home, interaction: undefined, failureCapture: undefined, images: [] }).status,
    summary.status,
  );
  const pricing = {
    invariant: "interaction",
    interaction: "faq",
    failureCapture: "failure",
    images: ["desktop-home.png", "desktop-price.png", "desktop-failure.png"],
  };
  assert.equal(check(pricing).status, "suspected");
  const beforePrice = {
    ...pricing,
    interaction: "hero-navigation",
    captures: ["home"],
    images: ["desktop-home.png", "desktop-failure.png"],
  };
  assert.equal(check(beforePrice).status, "suspected");
  for (const change of [
    { ...home, interaction: secret },
    { ...home, images: [] },
    { ...home, images: ["mobile-failure.png"] },
    { ...home, failureCapture: secret },
    {
      ...home,
      interaction: undefined,
      invariant: "blocked-request",
      network: { ...desktop?.network, blocked: 1 },
    },
    { ...pricing, interaction: "hero-navigation" },
    { ...pricing, failureCapture: undefined },
    { ...beforePrice, interaction: "faq" },
    { ...beforePrice, interaction: undefined, invariant: "fixture-price" },
  ])
    rejected(() => check(change), "headRun.results");
});

test("browser ties click invariants to the observed activation and attribution", (t) => {
  const { summarize } = temp(t);
  const report = comparison();
  const { headRun } = report;
  const [desktop] = report.baseRun.results;
  assert.ok(desktop);
  const check = (
    invariant: string,
    attribution: string,
    count: number,
    collector = Math.max(0, count - 2),
    blocked = 0,
    checkout = count,
  ) => {
    const activations = desktop.activations.slice(0, count);
    const click = activations.at(-1);
    assert.ok(click);
    activations[count - 1] = { ...click, attribution };
    const failed = {
      ...desktop,
      status: "fail",
      invariant,
      activations,
      steps: desktop.steps.slice(0, Math.min(4, count + 1)),
      stoppedAt: click.step,
      network: { checkout, collector, failedCollector: 0, blocked },
    };
    return summarize(
      { ...report, headRun: { ...headRun, results: [failed, headRun.results[1]] } },
      () => report.versions.lock,
    );
  };
  // At the post-click checkpoint both tracked responses must have arrived.
  for (const invariant of ["consent", "blocked-request", "checkout"]) {
    const blocked = Number(invariant === "blocked-request");
    const checkout = invariant === "checkout" ? 5 : 4;
    rejected(() => check(invariant, "valid", 4, 1, blocked, checkout), "headRun.results");
    assert.equal(check(invariant, "valid", 4, 2, blocked, checkout).status, "suspected");
  }
  // A collector failure can stop mid-click, before its response.
  assert.equal(check("collector", "valid", 4, 1).status, "suspected");
  assert.equal(check("click-id", "absent", 3).status, "suspected");
  assert.equal(check("duplicate-click-id", "reused", 4, 1).status, "suspected");
  rejected(() => check("duplicate-click-id", "reused", 4, 0), "headRun.results");
  for (const count of [1, 2]) {
    rejected(() => check("unexpected-attribution", "reused", count), "headRun.results");
    assert.equal(check("unexpected-attribution", "valid", count).status, "suspected");
  }
  rejected(() => check("duplicate-click-id", "reused", 3), "headRun.results");
  rejected(() => check("click-id", "valid", 3), "headRun.results");
  rejected(() => check("unexpected-attribution", "valid", 3), "headRun.results");
});

test("browser requires distinct snapshot, head and replay attempts before comparing inputs", (t) => {
  const { summarize } = temp(t);
  const report = comparison();
  const { headRun, baseRun, snapshotAttempt } = report;
  const id = "abcd1234-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  for (const change of [
    { headRun: { ...headRun, attempt: snapshotAttempt } },
    { baseRun: { ...baseRun, attempt: snapshotAttempt } },
    { headRun: { ...headRun, attempt: id }, baseRun: { ...baseRun, attempt: id.toUpperCase() } },
  ])
    rejected(
      () => summarize({ ...report, ...change }, () => assert.fail("invalid evidence")),
      "attempt",
    );
});

test("browser keeps bootstrap, build, command and viewport failures inconclusive", (t) => {
  const { summarize } = temp(t);
  const { headRun, baseRun: _, ...scope } = sample(pins);
  scope.status = "inconclusive";
  const bootstrap = summarize({ ...scope, stoppedAt: "playwright-install", exitCode: 1 });
  assert.equal(bootstrap.status, "inconclusive");
  assert.equal(bootstrap.infrastructure.stoppedAt, "playwright-install");
  const cancelled = { ...scope, baseRun: { status: "not run", reason: "Cancelled" } };
  assert.equal(summarize(cancelled).status, "inconclusive");
  const common = {
    ...scope,
    baseRun: { status: "not run", reason: "Equivalent base inputs unavailable" },
  };
  const stop = { sha: pins.head, attempt: headRun.attempt, cleanup: true, status: "inconclusive" };
  const stopped = summarize({ ...common, headRun: { ...stop, stoppedAt: "build", exitCode: 2 } });
  assert.equal(stopped.status, "inconclusive");
  assert.ok(stopped.infrastructure.head && "stoppedAt" in stopped.infrastructure.head);
  assert.equal(stopped.infrastructure.head.stoppedAt, "build");
  const unavailable = {
    device: "desktop",
    viewport: [1440, 900],
    status: "inconclusive",
    reason: "Browser or evidence unavailable",
  };
  const startup = {
    ...headRun.results[0],
    status: "inconclusive",
    steps: [],
    stoppedAt: "home",
    startup: "connect",
    invariant: "infrastructure",
    captures: [],
    images: [],
    original: null,
    activations: [],
    network: { blocked: 0, collector: 0, failedCollector: 0, checkout: 0 },
  };
  for (const patch of [
    { checks: { ...headRun.checks, artifact: "nonzero" } },
    { results: [unavailable, headRun.results[1]] },
    { results: [startup, headRun.results[1]] },
  ])
    assert.equal(
      summarize({ ...common, headRun: { ...headRun, ...stop, ...patch } }).status,
      "inconclusive",
    );
});

test("browser rejects preflight, wrong outer pins, mismatched replays and fabricated passes", (t) => {
  const { summarize } = temp(t);
  const report = sample(pins);
  const { headRun } = report;
  for (const field of ["pr", "target", "head", "base"] as const)
    rejected(() => summarize({ ...report, [field]: field === "pr" ? 99 : "d".repeat(40) }), field);
  rejected(() => summarize({ ...report, pr: "42" }), "pr");
  rejected(() => summarize({ ...report, status: "preflight only, not run" }), "status");
  rejected(() => summarize({ ...report, snapshotAttempt: undefined }), "snapshotAttempt");
  rejected(() => summarize({ ...report, headRun: undefined }), "headRun");
  rejected(() => summarize({ ...report, headRun: { ...headRun, sha: pins.base } }), "headRun.sha");
  const failed = comparison();
  rejected(
    () => summarize({ ...failed, baseRun: { ...failed.baseRun, sha: pins.target } }),
    "baseRun.sha",
  );
  rejected(() => summarize({ ...report, cleanup: false }), "cleanup");
  rejected(
    () => summarize({ ...report, baseRun: { ...report.baseRun, sha: pins.head } }),
    "baseRun",
  );
  rejected(() => summarize({ ...report, headRun: { ...headRun, stoppedAt: "build" } }), "headRun");
  rejected(() => summarize({ ...report, route: secret }), "route");
  rejected(() => summarize({ ...report, flows: [{ id: secret }] }), "flows");
  const [desktop, mobile] = headRun.results;
  assert.ok(desktop && mobile);
  for (const patch of [
    { results: [] },
    { results: [desktop, desktop] },
    { results: undefined },
    { status: "fail" },
    { checks: { ...headRun.checks, budget: "nonzero" } },
    ...[
      { viewport: [1, 1] },
      { steps: [secret] },
      { activations: [] },
      { invariant: secret },
      { network: { ...desktop.network, checkout: 0 } },
      { consoleErrors: 100001 },
    ].map((change) => ({ results: [{ ...desktop, ...change }, mobile] })),
  ])
    rejected(() => summarize({ ...report, headRun: { ...headRun, ...patch } }), "headRun");
});

test("browser reads only bounded regular UTF-8 JSON, without reflecting file names or contents", (t) => {
  const { file, dir, summarize } = temp(t);
  const path = join(dir, secret);
  for (const invalid of [dir, path]) rejected(() => browser(invalid, pins), "input");
  summarize(sample(pins));
  symlinkSync(file, path);
  rejected(() => browser(path, pins), "input");
  for (const bytes of [
    secret,
    Buffer.from([34, 255, 34]),
    `${JSON.stringify(sample(pins))}${" ".repeat(128 * 1024)}`,
  ]) {
    writeFileSync(file, bytes);
    rejected(() => browser(file, pins), "input");
  }
});
