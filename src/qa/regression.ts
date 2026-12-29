import type { Device } from "./evidence.ts";
import type { GoalResult, Plan } from "./goal.ts";

type Observation = {
  device: Device;
  status: string;
  steps?: string[];
  stoppedAt?: string | null;
  invariant?: string | null;
  interaction?: string | undefined;
};
type Side = {
  stoppedAt?: string | undefined;
  checks?: Record<string, string> | undefined;
  results?: Observation[] | undefined;
  extra?: GoalResult[] | undefined;
};
type State = "pass" | "fail" | "unknown";
type Row = {
  area: "smoke" | "journey" | "checks";
  device: Device | "repository";
  step: string;
  base: State;
  head: State;
  change: "stable" | "suspected" | "improved" | "existing" | "inconclusive";
};
function smoke(run: Observation | undefined, name: string): State {
  if (run?.steps?.includes(name)) return "pass";
  return run?.status === "fail" && run.stoppedAt === name ? "fail" : "unknown";
}
function extra(row: GoalResult | undefined, index: number): State {
  return !row || row.status === "inconclusive" ? "unknown" : (row.steps[index] ?? "unknown");
}
function check(value: string | undefined): State {
  return value === "pass" ? "pass" : value === "nonzero" ? "fail" : "unknown";
}

// A failure in one device or later checkpoint does not erase a valid earlier pair.
export function compareRuns(
  base: Side | undefined,
  head: Side | undefined,
  plan: Plan | null,
  clean: boolean,
) {
  const rows: Row[] = [];
  function add(
    area: Row["area"],
    device: Row["device"],
    step: string,
    b: State,
    h: State,
    same = true,
  ) {
    const change =
      !clean || b === "unknown" || h === "unknown"
        ? "inconclusive"
        : b === "pass"
          ? h === "pass"
            ? "stable"
            : area === "checks"
              ? "inconclusive"
              : "suspected"
          : h === "pass"
            ? "improved"
            : same && area !== "checks"
              ? "existing"
              : "inconclusive";
    rows.push({ area, device, step, base: b, head: h, change });
  }
  for (const name of ["vitest", "artifact", "budget", "playwright"])
    add("checks", "repository", name, check(base?.checks?.[name]), check(head?.checks?.[name]));
  for (const [i, device] of (["desktop", "mobile"] as const).entries()) {
    const before = base?.results?.[i],
      after = head?.results?.[i];
    for (const step of [
      "home",
      "pricing",
      "undecided",
      "refused",
      "accepted",
      "collector-failure",
      "revoked",
    ])
      add(
        "smoke",
        device,
        step,
        smoke(before, step),
        smoke(after, step),
        before?.invariant === after?.invariant && before?.interaction === after?.interaction,
      );
    for (const [n] of plan?.steps.entries() ?? [])
      add("journey", device, String(n + 1), extra(base?.extra?.[i], n), extra(head?.extra?.[i], n));
  }
  const suspected = rows.filter((row) => row.change === "suspected").length;
  const incomplete = !plan || rows.some((row) => row.change === "inconclusive");
  return {
    status: suspected ? "suspected" : incomplete ? "inconclusive" : "no-regression-observed",
    suspected,
    incomplete,
    rows,
  };
}
