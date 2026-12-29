import { createHash } from "node:crypto";
import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { planFlows } from "../index/flows.ts";
import { LandingGit } from "../index/git.ts";
import { eligible } from "../index/privacy.ts";
import { ensureIndexed } from "../index/revision.ts";
import { search } from "../index/search.ts";
import { sameDependencies } from "../qa/dependencies.ts";
import { inputs } from "../qa/inputs.ts";
import { browser } from "./browser.ts";
import { patch, scrub } from "./patch.ts";
import { discovery, goalDiscovery, model, verification, version } from "./protocol.ts";

export type Mode = "diff" | "context" | "browser";
export interface Selection {
  pr: number;
  target: string;
  head: string;
  modes: Mode[];
  file?: string;
}

async function retrieve(
  db: Client,
  paths: Map<string, string>,
  excluded: Set<string>,
  base: string,
  head: string,
  local: boolean,
) {
  const chunks = [];
  const seen = new Set<string>();
  const seeds = local ? paths : Array.from(paths).slice(0, 8);
  let queries = 0;
  let remaining = 64 * 1024;
  for (const [path, status] of seeds) {
    if (remaining < 128) break;
    queries++;
    const result = await search(db, status === "D" ? base : head, path);
    for (const { path, sha, start, end, reason, text } of result.results) {
      const key = JSON.stringify([path, sha, start, end]);
      if (seen.has(key) || excluded.has(path) || !eligible(path) || scrub(path) !== path) continue;
      seen.add(key);
      const entry = {
        path,
        sha,
        side: sha === head ? "head" : "base",
        start,
        end,
        reason,
        text: scrub(text),
      };
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (bytes > remaining) continue;
      remaining -= bytes;
      chunks.push(entry);
    }
  }
  return { chunks, queries };
}

export interface LocalSelection {
  signal?: AbortSignal;
  diffGoal?: string;
  repository: string;
  requestId: string;
  target: string;
  head: string;
  modes: Mode[];
}

export interface QAReference {
  gallery?: string;
  id?: string;
  file?: string;
  status: string;
  cleanup?: boolean;
  attempts: string[];
  notRun: string[];
  replay: string;
  next?: string;
}

export async function prepareMaterial(
  db: Client,
  selection: Selection | LocalSelection,
  git: LandingGit,
) {
  const { target, head, modes } = selection;
  const local = !("pr" in selection);
  const pr = local ? undefined : selection.pr;
  const goal = local && selection.diffGoal ? { diffGoal: selection.diffGoal } : {};
  const file = local ? undefined : selection.file;
  try {
    git.pin(target);
  } catch {
    throw new SetupError(
      "Cannot resolve TARGET_SHA. Check the local landing Git objects and retry.",
    );
  }
  try {
    git.pin(head);
  } catch {
    throw new SetupError("Cannot resolve HEAD_SHA. Check the local landing Git objects and retry.");
  }
  const base = git.mergeBase(target, head);
  const pins = local
    ? {
        origin: "local" as const,
        policy: "commits-v1",
        repository: selection.repository,
        target,
        head,
        base,
      }
    : { pr, target, head, base };
  const changes = git.changes(base, head);
  // Review shipped code and consent before tests and docs when a huge patch
  // exceeds a single model window. Apply the same order to all arms.
  const priority = (path: string) =>
    path === "src/modules/analytics/shared-preference.ts"
      ? 0
      : path.startsWith("src/")
        ? 1
        : path.startsWith("scripts/")
          ? 2
          : 3;
  const paths = new Map([...changes.paths].sort(([a], [b]) => priority(a) - priority(b)));
  const { lines, omittedFiles } = patch(git, base, head, { ...changes, paths }, local);
  const needsIndex = modes.some((mode) => mode !== "diff");
  if (local && needsIndex) await ensureIndexed(db, git, base, head, selection.signal);
  const plan = needsIndex ? await planFlows(db, git, target, base, head, changes) : undefined;
  const qa =
    file && pr !== undefined
      ? browser(file, { pr, target, head, base, scenario: plan?.scenario }, () => {
          if (plan?.scenario !== plan?.baseScenario) return undefined;
          // A transient Git error must abort before inference, not silently
          // generate a different, billable fingerprint for identical pins.
          const source = inputs(git, head);
          return sameDependencies(source, inputs(git, base)) ? source.lockDigest : undefined;
        })
      : undefined;
  const seeds = new Map(lines.map(({ path }) => [path, changes.paths.get(path) ?? "M"]));
  const context = plan
    ? await retrieve(db, seeds, changes.excludedPaths, base, head, local)
    : undefined;
  const flows = plan?.selected.map(({ id, expected, matched, missingAnchors }) => ({
    id,
    expected,
    matched,
    gaps: missingAnchors.length,
  }));
  function jobs(summary = qa, reference?: QAReference, qaKey?: string) {
    return modes.map((mode) => {
      const enriched = mode !== "diff";
      const evidence = mode === "browser" ? summary : undefined;
      const chunks = enriched ? context?.chunks : [];
      const input = {
        ...goal,
        lines: lines.map((line, i) => ({ anchor: i + 1, ...line })),
        ...(enriched && { flows, chunks }),
        browser: evidence,
      };
      const prompt = JSON.stringify(input);
      const coverage = {
        changedLines: lines.length,
        includedPaths: [...seeds.keys()],
        excludedFiles: changes.excluded,
        omittedFiles,
        queries: enriched ? context?.queries : 0,
        citations: chunks?.map(({ text: _, ...citation }) => citation),
        ...(enriched && {
          unqueriedPaths: seeds.size - (context?.queries ?? 0),
          flows,
          broadenedBy: plan?.broadenedBy,
          skipped: plan?.skipped,
          unmapped: plan?.unmapped.length,
          registryMatchesHead: plan?.registryMatchesHead,
          scenario: plan?.scenario,
          inactive: plan?.inactive,
        }),
        browser: evidence ?? "not supplied",
      };
      const scope = {
        ...pins,
        ...goal,
        ...(mode === "browser" && qaKey && { qaKey }),
        version,
        model,
        mode,
        inputBytes: Buffer.byteLength(prompt),
        coverage,
      };
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([scope, goal.diffGoal ? goalDiscovery : discovery, verification, prompt]),
        )
        .digest("hex");
      // Presentation, QA attempt IDs and request identity never change the analysis.
      return {
        scope: {
          ...scope,
          ...(local && { requestId: selection.requestId }),
          ...(reference && { qa: reference }),
        },
        fingerprint,
        input,
      };
    });
  }
  return { jobs, plan, hasLines: lines.length > 0 };
}

export async function material(db: Client, selection: Selection, git = new LandingGit()) {
  return (await prepareMaterial(db, selection, git)).jobs();
}

export type Material = Awaited<ReturnType<typeof material>>[number];
