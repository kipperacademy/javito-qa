import type { Client } from "pg";
import { SetupError } from "../config.ts";
import type { LandingGit } from "./git.ts";
import { notApplicable, profile, type Scenario, scenarioSQL } from "./profiles.ts";
import { revision } from "./revision.ts";

export interface Flow {
  id: string;
  priority: number;
  expected: string;
  routes: string[];
  sources: string[];
  tests: string[];
  contracts: string[];
  verified_sha: string;
}

export function links(flow: Flow, path: string) {
  return (
    flow.sources.some((s) => (s.endsWith("/") ? path.startsWith(s) : path === s)) ||
    flow.tests.includes(path) ||
    flow.contracts.includes(path)
  );
}

interface File {
  revision: string;
  path: string;
  available: boolean;
  dependencies: string[];
}
type Tree = Map<string, File>;

// Propagate each approved anchor down to its dependencies once per tree.
// A changed dependency then knows which flows import it, even through cycles.
function impacted(matches: (path: string) => boolean, tree: Tree) {
  const reached = new Map<string, string>();
  for (const path of tree.keys()) if (matches(path)) reached.set(path, path);
  for (const [path, anchor] of reached) {
    for (const dependency of tree.get(path)?.dependencies ?? []) {
      if (!reached.has(dependency)) reached.set(dependency, anchor);
    }
  }
  return reached;
}

function missing(flow: Flow, tree: Tree) {
  return [...flow.sources, ...flow.tests, ...flow.contracts].filter((path) => {
    if (!path.endsWith("/")) return !tree.get(path)?.available;
    for (const f of tree.values()) if (f.path.startsWith(path) && f.available) return false;
    return true;
  });
}

const globalPaths = new Set([
  "src/layouts/Base.astro",
  "src/styles/global.css",
  "content/published.json",
]);

export function selectFlows(
  registry: Flow[],
  before: Tree,
  after: Tree,
  diff: ReturnType<LandingGit["changes"]>,
) {
  const global = (path: string) => globalPaths.has(path);
  const baseGlobal = diff.paths.size ? impacted(global, before) : undefined;
  const headGlobal = diff.paths.size ? impacted(global, after) : undefined;
  const changes = Array.from(diff.paths, ([path, status]) => {
    const unavailable =
      (status !== "A" && !before.get(path)?.available) ||
      (status !== "D" && !after.get(path)?.available);
    const direct: string[] = [];
    const via: { id: string; from: string; side: string }[] = [];
    return {
      path,
      status,
      direct,
      via,
      unavailable,
      global: global(path) || baseGlobal?.has(path) === true || headGlobal?.has(path) === true,
    };
  });
  const affected = new Set<string>();
  const mapped = new Set<string>();
  for (const flow of registry) {
    if (!changes.length) break;
    const matches = (path: string) => links(flow, path);
    const base = impacted(matches, before);
    const head = impacted(matches, after);
    // F22's generic page prefix matches the no-JS check but not a feature.
    // Determine reachability separately from the one importer shown as evidence.
    const feature = (path: string) =>
      matches(path) &&
      (!path.startsWith("src/pages/") ||
        path === "src/pages/privacidade.astro" ||
        path === "src/pages/termos.astro");
    const featureBase = flow.id === "F22" ? impacted(feature, before) : base;
    const featureHead = flow.id === "F22" ? impacted(feature, after) : head;
    for (const change of changes) {
      const { path } = change;
      if (links(flow, path)) change.direct.push(flow.id);
      else {
        const from =
          featureHead.get(path) ?? head.get(path) ?? featureBase.get(path) ?? base.get(path);
        if (!from) continue;
        change.via.push({
          id: flow.id,
          from: diff.excludedPaths?.has(from) ? "[excluded]" : from,
          side: head.has(path) ? "head" : "base",
        });
      }
      affected.add(flow.id);
      if (flow.id !== "F22" || featureHead.has(path) || featureBase.has(path)) mapped.add(path);
    }
  }

  const unmapped = changes.filter((c) => !c.global && !mapped.has(c.path)).map((c) => c.path);
  const broadenedBy: string[] = [];
  if (changes.some((c) => c.global)) broadenedBy.push("global");
  if (diff.excluded) broadenedBy.push("excluded");
  if (unmapped.length) broadenedBy.push("unmapped");
  if (changes.some((c) => c.unavailable)) broadenedBy.push("unavailable");

  const selected = [];
  const skipped = [];
  for (const flow of registry) {
    const smoke = ["F01", "F02", "F03"].includes(flow.id);
    const matched = affected.has(flow.id);
    if (!smoke && !matched && !broadenedBy.length) {
      skipped.push(flow.id);
      continue;
    }
    selected.push({ ...flow, smoke, matched, missingAnchors: missing(flow, after) });
  }
  return {
    smoke: {
      route: "/",
      viewports: [
        [1440, 900],
        [390, 844],
      ],
      checks: ["Reach #preco", "Inspect enrollment destination", "No analytics before consent"],
    },
    excludedChanges: diff.excluded,
    unmapped,
    broadenedBy,
    changes,
    selected,
    skipped,
  };
}

export async function planFlows(
  db: Client,
  git: LandingGit,
  target: string,
  base: string,
  head: string,
  changes?: ReturnType<LandingGit["changes"]>,
) {
  const revisions = [revision(base), revision(head)];
  const found = await db.query<{ revision: string; scenario: Scenario }>(
    `SELECT revision,${scenarioSQL} AS scenario FROM "index".revisions r WHERE revision=ANY($1)`,
    [revisions],
  );
  for (const sha of new Set([base, head])) {
    if (!found.rows.some((row) => row.revision === revision(sha)))
      throw new SetupError(
        `Revision ${sha} not indexed. Run npm run index -- ${target} ${head} and retry.`,
      );
  }
  const layout = (sha: string) =>
    found.rows.find((r) => r.revision === revision(sha))?.scenario ?? "club-offer";
  const scenario = layout(head);
  const baseScenario = layout(base);
  const { rows: approved } = await db.query<Flow>(
    "SELECT * FROM knowledge.flows ORDER BY priority,id",
  );
  if (approved.length !== 25)
    throw new SetupError(
      "Incomplete flow registry. Check local migrations and restore the approved registry.",
    );
  const registry = profile(approved, scenario);
  const diff = changes ?? git.changes(base, head);
  const withEdges = diff.paths.size > 0;
  const { rows } = await db.query<File>(
    `
    SELECT m.revision,f.path,NOT f.skipped AND EXISTS(
      SELECT FROM "index".chunks c WHERE c.file_id=f.id AND (NOT (f.path=ANY($2)) OR c.kind='test')
    ) AS available, CASE WHEN $3 THEN ARRAY(
      SELECT d.path FROM "index".edges e JOIN "index".files d ON d.id=e.dependency
      WHERE e.revision=m.revision AND e.importer=m.file_id
    ) ELSE ARRAY[]::text[] END AS dependencies
    FROM "index".manifest m JOIN "index".files f ON f.id=m.file_id
    WHERE m.revision=ANY($1) ORDER BY m.revision,f.path
  `,
    [withEdges ? revisions : [revision(head)], registry.flatMap((f) => f.tests), withEdges],
  );
  const tree = (sha: string) =>
    new Map(rows.filter((r) => r.revision === revision(sha)).map((f) => [f.path, f]));
  const present = new Set(rows.map((f) => f.path));
  const inactive = registry.filter((f) => notApplicable(f, scenario, present)).map((f) => f.id);
  const plan = selectFlows(
    registry.filter((f) => !inactive.includes(f.id)),
    withEdges ? tree(base) : new Map(),
    tree(head),
    diff,
  );
  const gaps =
    plan.broadenedBy.some((r) => r !== "global") ||
    plan.selected.some((f) => f.missingAnchors.length);
  const registryMatchesHead = registry.every((f) => f.verified_sha === head);
  const next = gaps
    ? "Inspect mapping gaps and missing anchors before QA. See docs/landing-flows.md."
    : "Review selected journeys in docs/landing-flows.md before QA.";
  return {
    status: "planned, not run",
    target,
    base,
    head,
    registryMatchesHead,
    scenario,
    baseScenario,
    inactive,
    next: registryMatchesHead ? next : `Check the mapping against this revision. ${next}`,
    ...plan,
  };
}
