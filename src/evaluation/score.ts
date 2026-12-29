import { createHash } from "node:crypto";
import type { Case, Input } from "./input.ts";

const ordered = <T extends { id: string }>(items: T[]) =>
  items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const ratio = (n: number, d: number) => (d ? n / d : 0);
function f1(tp: number, fp: number, fn: number) {
  return {
    tp,
    fp,
    fn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    score: ratio(2 * tp, 2 * tp + fp + fn),
  };
}

function martian(cases: Extract<Input, { suite: "martian" }>["cases"]) {
  let tp = 0,
    fp = 0,
    fn = 0;
  const results = cases.map((c) => {
    const matched = new Set(c.issues.flatMap((issue) => issue.matches));
    const core = c.gold.filter((g) => g.category !== "style" && g.category !== "speculative");
    const missed = core.filter((g) => !matched.has(g.id));
    // A match outside Core is neither a TP nor an unmatched finding.
    const unmatched = c.issues.filter((issue) => !issue.matches.length).map((issue) => issue.id);
    const counts = f1(core.length - missed.length, unmatched.length, missed.length);
    tp += counts.tp;
    fp += counts.fp;
    fn += counts.fn;
    return {
      id: c.id,
      ...counts,
      criticalMisses: missed.filter((g) => g.critical).map((g) => g.id),
      unmatched,
    };
  });
  return {
    metric: "core-f1-v1",
    complete: true,
    ...f1(tp, fp, fn),
    criticalMisses: results.reduce((n, r) => n + r.criticalMisses.length, 0),
    cases: results,
  };
}

function bucket() {
  return { passed: 0, eligible: 0, errors: 0 };
}
function rate(b: ReturnType<typeof bucket>) {
  return { ...b, score: b.errors || !b.eligible ? null : b.passed / b.eligible };
}
function crab(cases: Extract<Input, { suite: "crab" }>["cases"]) {
  const totals = bucket();
  const kinds = { behavioral: bucket(), structural: bucket(), unclassified: bucket() };
  const results = cases.map((c) => {
    const counts = bucket();
    const excluded: string[] = [];
    const errors: string[] = [];
    for (const check of c.checks) {
      const eligible = check.original === "fail" && check.human === "pass";
      const unknown = check.original === "error" || check.human === "error";
      if (!unknown && !eligible) {
        excluded.push(check.id);
        continue;
      }
      const outcome = c.review.length ? check.candidate : check.original;
      const error = unknown || outcome === null || outcome === "error";
      if (error) errors.push(check.id);
      for (const b of [totals, kinds[check.kind], counts]) {
        if (eligible) b.eligible++;
        if (error) b.errors++;
        else if (outcome === "pass") b.passed++;
      }
    }
    return {
      id: c.id,
      ...rate(counts),
      excluded,
      errorChecks: errors,
      criticalMisses: [] as string[],
    };
  });
  return {
    metric: "validated-pass-rate-v1",
    complete: rate(totals).score !== null,
    ...rate(totals),
    behavioral: rate(kinds.behavioral),
    structural: rate(kinds.structural),
    unclassified: rate(kinds.unclassified),
    excluded: results.reduce((n, r) => n + r.excluded.length, 0),
    cases: results,
  };
}

// Bind the actual labeled case set, not just a caller-supplied dataset name.
// Reviewer versions and candidate outcomes must not partition their own history.
function manifest(c: Case) {
  return [
    c.id,
    c.revision,
    "gold" in c
      ? ordered(c.gold).map((g) => [g.id, g.category, g.critical])
      : ordered(c.checks).map((t) => [t.id, t.kind, t.original, t.human]),
  ];
}
export function score(input: Input) {
  const { suite, origin, mode, dataset, engine, environment, reviewer } = input;
  const result = input.suite === "martian" ? martian(input.cases) : crab(input.cases);
  const series = createHash("sha256")
    .update(
      JSON.stringify([
        suite,
        origin,
        mode,
        dataset,
        engine,
        environment,
        result.metric,
        ordered<Case>(input.cases).map(manifest),
      ]),
    )
    .digest("hex");
  return { suite, origin, mode, dataset, engine, environment, reviewer, series, ...result };
}

export type Score = ReturnType<typeof score>;
export type Baseline = { id: string; version: string; score: number; cases: Score["cases"] };
// Absorb floating-point noise from averaging up to ten fractions. Never
// decide from the rounded report: valid micro-F1 drops can exceed 3 pp by <1e-9.
const noise = 8 * Number.EPSILON;
function dropped(value: number | null, reference: number | null) {
  return value !== null && reference !== null && reference - value > 0.03 + noise;
}
function delta(value: number | null, reference: number | null) {
  if (value === null || reference === null) return null;
  const pp = (value - reference) * 100;
  const display = Number(pp.toFixed(9));
  return display === -3 && dropped(value, reference) ? pp : display;
}
export function compare(current: Score, history: Baseline[]) {
  const recent = history.slice(0, 10);
  const mean = recent.length ? recent.reduce((n, r) => n + r.score, 0) / recent.length : null;
  const approved = recent[0];
  const before = new Map(approved?.cases.map((c) => [c.id, c]));
  const paired = current.cases.flatMap((c) => {
    const previous = before.get(c.id);
    if (!previous) return [];
    const missed = new Set(previous.criticalMisses);
    const newCriticalMisses = c.criticalMisses.filter((id) => !missed.has(id));
    const deltaPP = delta(c.score, previous.score);
    // Micro F1 can move even if this case's F1 stays zero.
    const counts =
      "tp" in c && "tp" in previous
        ? { tp: c.tp - previous.tp, fp: c.fp - previous.fp, fn: c.fn - previous.fn }
        : null;
    return deltaPP || newCriticalMisses.length || counts?.tp || counts?.fp || counts?.fn
      ? [{ id: c.id, deltaPP, counts, newCriticalMisses }]
      : [];
  });
  const vsMeanPP = delta(current.score, mean);
  const vsApprovedPP = delta(current.score, approved?.score ?? null);
  return {
    sample: recent.length,
    mean,
    vsMeanPP,
    approved: approved
      ? { id: approved.id, version: approved.version, score: approved.score }
      : null,
    vsApprovedPP,
    investigate: dropped(current.score, mean) || dropped(current.score, approved?.score ?? null),
    hold: paired.some((c) => c.newCriticalMisses.length > 0),
    paired,
  };
}
