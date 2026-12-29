import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { SetupError } from "../config.ts";
import type { Scenario } from "../index/profiles.ts";
import { type Device, evidence, viewports } from "../qa/evidence.ts";
import { consistentGoal, goalResult, planningSchema } from "../qa/goal.ts";
import { compareRuns } from "../qa/regression.ts";
import { agentBrowser, image, playwright } from "../qa/sandbox.ts";

function invalid(field: string, expected: string): never {
  throw new SetupError(
    `Invalid --qa FILE ${field}: expected ${expected}. Supply the matching private qa --live JSON stdout or report.json and retry.`,
  );
}

export function readEvidence(file: string): unknown {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 128 * 1024) throw Error();
      const data = Buffer.alloc(stat.size + 1);
      if (readSync(fd, data) !== stat.size) throw Error();
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, stat.size)),
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    invalid("input", "a regular UTF-8 JSON file up to 128 KiB, not a symlink");
  }
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const outcome = z.enum(["pass", "fail", "inconclusive"]);
const check = z.enum(["pass", "nonzero"]);
const desktop = z.tuple([z.literal(viewports.desktop[0]), z.literal(viewports.desktop[1])]);
const mobile = z.tuple([z.literal(viewports.mobile[0]), z.literal(viewports.mobile[1])]);
const exitCode = z.int().min(1).max(255).optional();

// evidence() checks the completed prefix. A stopped step must also have reached
// the corresponding check in qa-driver.mjs, including any earlier captures.
function consistentStop(report: ReturnType<typeof evidence>) {
  const { stoppedAt: step, invariant, captures, original, activations, network, startup } = report;
  if (step === null) return true;
  const home = step === "home";
  const pricing = step === "pricing";
  const tracked = step === "accepted" || step === "collector-failure";
  const current = activations.filter((a) => a.step === step);
  const last = current.at(-1);
  const matched = last?.destinationMatched === true;
  const attributed = matched && last.attribution === "valid";
  const fixture = original?.target === "academy-checkout" && original.fixtureOffer;
  if ((captures.length || original?.fixtureOffer) && !fixture) return false;
  if (network.checkout < activations.filter((a) => a.destinationMatched).length) return false;
  if (
    (home || pricing || step === "undecided" || step === "refused") &&
    network.collector &&
    invariant !== "tracking-without-consent" &&
    invariant !== "interception"
  )
    return false;
  // The two accepted clicks precede the only simulated collector outage.
  if (step === "collector-failure" || step === "revoked") {
    if (network.collector < 2 + network.failedCollector) return false;
    if (step === "revoked" && network.failedCollector !== 1) return false;
  } else if (network.failedCollector) return false;
  // A click ID enters the driver's seen set only after a tracked click
  // completes with a matching collector response. The first two clicks
  // are untracked; only the fourth click or later can reuse an ID.
  if (activations.length < 4 && last?.attribution === "reused") return false;
  if (
    current.length === 2 &&
    (!current[0]?.destinationMatched || current[0].attribution !== "valid" || !network.collector)
  )
    return false;

  // passed() runs only after all observations for the current step succeeded.
  const checkpoint = home
    ? captures.length === 1
    : pricing
      ? captures.length === 2
      : current.length === (step === "accepted" ? 2 : 1) &&
        matched &&
        last.attribution === (tracked ? "valid" : "absent") &&
        (step !== "accepted" || network.collector >= 2) &&
        (step !== "collector-failure" || network.failedCollector === 1);
  switch (invariant) {
    case "hero":
      return home ? !original && !captures.length : pricing && captures.length === 1;
    case "fixture-price":
      return pricing && captures.length === 2;
    case "fixture-offer":
      return home
        ? original?.target === "academy-checkout" && !original.fixtureOffer
        : !pricing && (!last || matched);
    case "original-target":
      return home
        ? !captures.length && (original?.target !== "academy-checkout" || fixture)
        : !pricing && (!last || matched);
    case "consent":
      return home
        ? !original && !captures.length
        : step === "accepted"
          ? !last || checkpoint
          : (step === "refused" || step === "revoked") && !last;
    case "original-page":
      return matched;
    case "unexpected-attribution":
      return !tracked && matched;
    case "click-id":
      return (
        tracked && matched && (last.attribution === "absent" || last.attribution === "invalid")
      );
    case "click-time":
      return tracked && matched && last.attribution === "invalid";
    case "duplicate-click-id":
      return tracked && matched && last.attribution === "reused" && activations.length > 3;
    case "blocked-request":
      return checkpoint && network.blocked > 0;
    case "checkout":
      return (
        last?.destinationMatched === false ||
        (checkpoint && network.checkout !== activations.length)
      );
    case "collector":
      // Revocation starts after three matching purchases. A purchase-count
      // mismatch at its checkpoint needs at least one more request.
      return (tracked && attributed) || (step === "revoked" && checkpoint && network.collector > 3);
    case "tracking-without-consent":
      // Prior completed purchases cannot retroactively become premature.
      // During the outage consent stays on, so even a blocked URL alone
      // cannot trigger the driver's premature flag.
      if (step === "collector-failure") return network.collector > 2;
      return (
        network.blocked > 0 ||
        network.collector > (step === "revoked" ? 3 : 0) ||
        (step === "accepted" && !last) ||
        (!home && !pricing && !tracked && checkpoint)
      );
    case "infrastructure":
      return !home || (startup !== undefined && !captures.length);
    case "interaction":
      return !home || !captures.length;
    case "interception":
      return true;
    default:
      return false;
  }
}

function result(device: Device) {
  const dimensions = {
    device: z.literal(device),
    viewport: device === "desktop" ? desktop : mobile,
  };
  const unavailable = z
    .strictObject({
      ...dimensions,
      status: z.literal("inconclusive"),
      reason: z.literal("Browser or evidence unavailable"),
    })
    .transform(() => ({ device, status: "inconclusive" as const }));
  // Reuse the driver's validation of step order, stopped steps, activations and counts.
  // Neither the screenshot names nor any other metadata enter the summary.
  const observed = z
    .object({
      ...dimensions,
      images: z.array(z.string()).max(7),
      status: outcome,
      steps: z.unknown(),
      stoppedAt: z.string().nullable(),
      startup: z.string().optional(),
      invariant: z.string().nullable(),
      interaction: z.string().optional(),
      failureCapture: z.string().optional(),
      original: z.unknown(),
      activations: z.unknown(),
      captures: z.unknown(),
      network: z.unknown(),
      consoleErrors: z.unknown(),
    })
    .transform(({ device, viewport: _, images, ...driver }, ctx) => {
      try {
        const json = JSON.stringify(driver);
        if (Buffer.byteLength(json) > 16384) throw Error();
        const report = evidence(json);
        const { captures, failureCapture, interaction } = report;
        const names = failureCapture ? [...captures, failureCapture] : captures;
        if (
          images.length !== names.length ||
          // Older reports treated the two checkpoint filenames as opaque metadata.
          ((failureCapture || captures.length > 2) &&
            names.some((name, i) => images[i] !== `${device}-${name}.png`)) ||
          !consistentStop(report)
        )
          throw Error();
        const { status, steps, stoppedAt, startup, invariant, network, consoleErrors } = report;
        return {
          device,
          status,
          steps,
          stoppedAt,
          startup,
          invariant,
          interaction,
          network,
          consoleErrors,
        };
      } catch {
        ctx.addIssue({ code: "custom", message: "incomplete driver evidence" });
        return z.NEVER;
      }
    });
  return z.union([observed, unavailable]);
}

const run = z.object({
  sha,
  attempt: z.uuidv4(),
  cleanup: z.boolean(),
  status: outcome,
  stoppedAt: z
    .enum([
      "provision",
      "transfer",
      "build",
      "vitest",
      "artifact",
      "budget",
      "playwright",
      "serve",
      "desktop",
      "mobile",
      "goal-desktop",
      "goal-mobile",
    ])
    .optional(),
  exitCode,
  build: z.literal("pass").optional(),
  checks: z.object({ vitest: check, artifact: check, budget: check, playwright: check }).optional(),
  extra: z.tuple([goalResult, goalResult]).optional(),
  results: z.tuple([result("desktop"), result("mobile")]).optional(),
});
const versions = z.object({ lock: z.string().regex(/^[a-f0-9]{64}$/) });
const report = z.object({
  target: sha,
  scenario: z.enum(["club-offer", "legacy-entry"]).optional(),
  head: sha,
  base: sha,
  planning: planningSchema.optional(),
  snapshotAttempt: z.uuidv4(),
  versions: versions.optional(),
  route: z.literal("/"),
  fixture: z.literal("preview / CLUB_OFFER_MODE=fixture / intercepted collector"),
  downstreamCheckout: z.literal("not tested"),
  flows: z.tuple([
    z.object({ id: z.literal("F01") }),
    z.object({ id: z.literal("F02") }),
    z.object({ id: z.literal("F03") }),
  ]),
  viewports: z.tuple([desktop, mobile]),
  status: outcome,
  cleanup: z.boolean(),
  stoppedAt: z
    .enum([
      "provision",
      "node-version",
      "system-packages",
      "agent-browser-install",
      "playwright-project",
      "playwright-install",
      "playwright-chromium",
      "browser-path",
      "browser-open",
      "browser-version",
      "browser-close",
      "registry-policy",
      "dependency-transfer",
      "dependency-install",
      "offline-policy",
      "snapshot",
    ])
    .optional(),
  exitCode,
  headRun: run.optional(),
  baseRun: z
    .discriminatedUnion("status", [
      run,
      z.strictObject({ status: z.literal("not run"), reason: z.string() }),
    ])
    .optional(),
});

const prReport = report.extend({
  planning: z.never().optional(),
  pr: z.int().positive().max(2147483647),
  origin: z.never().optional(),
  repository: z.never().optional(),
  qaKey: z.never().optional(),
  cancelled: z.never().optional(),
});
const localReport = report.extend({
  origin: z.literal("local"),
  repository: z.string().min(1),
  qaKey: z.string().min(1),
  cancelled: z.boolean(),
  versions: versions
    .extend({
      image: z.literal(image),
      agentBrowser: z.literal(agentBrowser),
      playwright: z.literal(playwright),
    })
    .optional(),
});

function summarize(side: "headRun" | "baseRun", value: z.infer<typeof run>, expected: string) {
  if (value.sha !== expected) invalid(`${side}.sha`, "the matching pinned 40-character commit SHA");
  const { status, cleanup, stoppedAt, exitCode, build, checks, results } = value;
  if (stoppedAt) {
    if (status !== "inconclusive" || build || checks || results)
      invalid(side, "an inconclusive stopped run without completed results");
    return { infrastructure: { cleanup, stoppedAt, exitCode }, complete: false };
  }
  if (!build || !checks || !results || exitCode !== undefined)
    invalid(side, "build, four checks and complete desktop and mobile results");
  const complete =
    Object.values(checks).every((c) => c === "pass") &&
    results.every((r) => r.status !== "inconclusive");
  const failed = results.some((r) => r.status === "fail");
  if (status !== (failed ? "fail" : complete ? "pass" : "inconclusive"))
    invalid(`${side}.status`, "an outcome consistent with the checks and both browser results");
  return {
    infrastructure: { cleanup, build, checks },
    complete,
    observations: { status, results },
  };
}

function malformed(issue: z.core.$ZodIssue): never {
  // Use only schema paths and formats, never Zod messages containing submitted data.
  const field = issue.path.join(".") || "report";
  if (field === "pr") invalid(field, "a positive PR number (1–2147483647)");
  if (["target", "head", "base", "headRun.sha", "baseRun.sha"].includes(field))
    invalid(field, "a full 40-character lowercase hex SHA");
  if (field.includes("results"))
    invalid(
      field,
      "desktop and mobile Phase 4 evidence with consistent steps, invariants, captures and bounded counts, or an inconclusive stop",
    );
  if (field === "snapshotAttempt" || field.endsWith(".attempt"))
    invalid(field, "a live attempt UUID");
  if (issue.code === "invalid_value") invalid(field, issue.values.join(" or "));
  if (issue.code === "invalid_type") invalid(field, issue.expected);
  invalid(field, "the original Phase 4 live F01–F03 report field");
}

function validated<T>(parsed: z.ZodSafeParseResult<T>): T {
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (issue) malformed(issue);
  invalid("report", "a completed live Phase 4 report");
}

export function browser(
  file: string,
  pins: { pr: number; target: string; base: string; head: string; scenario?: Scenario | undefined },
  equivalent?: () => string | undefined,
) {
  const data = validated(prReport.safeParse(readEvidence(file)));
  for (const field of ["pr", "target", "base", "head"] as const) {
    if (data[field] !== pins[field])
      invalid(field, "an exact match for this review's PR and pinned SHAs");
  }
  // Reports predating scenario selection always ran the club-offer checks.
  if (pins.scenario && (data.scenario ?? "club-offer") !== pins.scenario)
    invalid(
      "scenario",
      "the checkout scenario for the pinned head; regenerate QA for this revision",
    );
  return observations(data, equivalent).summary;
}

export function localBrowser(
  value: unknown,
  pins: {
    repository: string;
    target: string;
    base: string;
    head: string;
    qaKey: string;
    lock: string;
    equivalent: boolean;
    paired?: boolean;
  },
) {
  if (value && typeof value === "object" && "pr" in value)
    invalid("scope", "a local report without a PR");
  const data = validated(localReport.safeParse(value));
  for (const field of ["repository", "target", "base", "head", "qaKey"] as const) {
    if (data[field] !== pins[field])
      invalid(field, "an exact match for the local repository, pinned SHAs and QA configuration");
  }
  const { cancelled, cleanup, headRun, baseRun } = data;
  if (Boolean(data.planning) !== Boolean(pins.paired))
    invalid("planning", "the paired local QA protocol");
  if (headRun && data.versions?.lock !== pins.lock)
    invalid("versions.lock", "the pinned head lockfile digest");
  if (data.status !== (cleanup && !cancelled && headRun ? headRun.status : "inconclusive"))
    invalid("status", "a result consistent with cancellation, cleanup and head evidence");
  if (baseRun?.status === "not run") {
    const reason = cancelled
      ? "Cancelled"
      : !pins.paired && headRun?.status === "pass"
        ? "No unexpected result"
        : !headRun?.cleanup
          ? "Cleanup unconfirmed"
          : !pins.equivalent
            ? "Equivalent base inputs unavailable"
            : undefined;
    if (baseRun.reason !== reason)
      invalid("baseRun", "a replay or a matching reason for skipping it");
  } else if (baseRun && !pins.equivalent) {
    invalid("baseRun", "a replay only with equivalent merge-base inputs");
  }
  return { ...observations(data, () => (pins.equivalent ? pins.lock : undefined)), cancelled };
}

function observations(data: z.infer<typeof report>, equivalent?: () => string | undefined) {
  const { cleanup, stoppedAt, exitCode, headRun, baseRun } = data;
  const baseReplay = baseRun?.status === "not run" ? undefined : baseRun;
  const attempts = [
    data.planning?.attempt,
    data.snapshotAttempt,
    headRun?.attempt,
    baseReplay?.attempt,
  ].filter((id) => id !== undefined);
  if (new Set(attempts.map((id) => id.toLowerCase())).size !== attempts.length)
    invalid("attempt", "distinct snapshot, head and base UUIDs");
  if (stoppedAt ? headRun || baseRun : !baseRun || exitCode !== undefined)
    invalid("report", "a bootstrap stop or a live run with baseRun comparison status");
  if (
    !headRun &&
    !stoppedAt &&
    !(
      baseRun?.status === "not run" &&
      (baseRun.reason === "Cancelled" || (!cleanup && baseRun.reason === "Cleanup unconfirmed"))
    )
  )
    invalid("headRun", "completed head evidence or an explicit infrastructure stop");
  if (baseReplay && (!headRun?.cleanup || (!data.planning && headRun.status === "pass")))
    invalid("baseRun", "a cleaned-up head and eligible replay");
  const plan = data.planning?.plan;
  for (const run of [headRun, baseReplay]) {
    if (!run) continue;
    if (plan?.steps.length && run.results) {
      if (!run.extra?.every((row) => consistentGoal(row, plan)))
        invalid("extra", "matching steps, captures and recording for both devices");
    } else if (run.extra) invalid("extra", "no observations without a plan and browser results");
  }
  const head = headRun && summarize("headRun", headRun, data.head);
  const base = baseReplay && summarize("baseRun", baseReplay, data.base);
  if (
    (cleanup && (headRun?.cleanup === false || baseReplay?.cleanup === false)) ||
    (data.status !== "inconclusive" && (!cleanup || data.status !== headRun?.status))
  )
    invalid("status/cleanup", "consistent run outcomes and confirmed cleanup for pass or fail");

  let status: "pass" | "inconclusive" | "suspected" = "inconclusive";
  if (data.status === "pass") status = "pass";
  const candidate =
    data.status === "fail" && head?.complete && base?.observations?.status === "pass";
  if (candidate && data.versions && equivalent?.() === data.versions.lock) status = "suspected";
  const paired = data.planning
    ? compareRuns(
        baseReplay,
        headRun,
        plan ?? null,
        cleanup && data.status === headRun?.status && !("cancelled" in data && data.cancelled),
      )
    : undefined;
  if (paired?.status === "suspected") status = "suspected";
  else if (paired?.incomplete || headRun?.extra?.some((row) => row.status !== "pass"))
    status = "inconclusive";
  const targeted = data.planning
    ? {
        plan: plan ?? null,
        head: headRun?.extra?.map(({ status, steps }, i) => ({
          device: i === 0 ? "desktop" : "mobile",
          status,
          steps,
        })),
        base: baseReplay?.extra?.map(({ status, steps }, i) => ({
          device: i === 0 ? "desktop" : "mobile",
          status,
          steps,
        })),
      }
    : undefined;
  const summary = {
    ...(paired && { regression: paired, targeted }),
    status,
    flows: data.flows.map(({ id }) => id),
    head: head?.observations,
    base: base?.observations,
    infrastructure: {
      cleanup,
      stoppedAt,
      exitCode,
      head: head?.infrastructure,
      base: base?.infrastructure,
    },
    limitations: [
      "Untrusted fixture observations, not proof of a regression or release readiness.",
      "Chromium only; no Safari, real analytics, downstream checkout or payment.",
      ...(!base?.observations ? ["No browser comparison with the merge base."] : []),
      ...(!paired && head?.observations?.status === "fail" && base?.observations?.status === "fail"
        ? [
            "Both head and merge base failed. Compare steps and devices; this does not establish a regression.",
          ]
        : []),
      ...(candidate && status !== "suspected"
        ? ["Equivalent dependency inputs not confirmed."]
        : []),
    ],
  };
  return { summary, attempts };
}
