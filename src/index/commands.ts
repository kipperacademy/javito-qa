import type { Client } from "pg";
import { SetupError } from "../config.ts";
import { transaction } from "../db.ts";
import { planFlows } from "./flows.ts";
import { LandingGit } from "./git.ts";
import { buildRevision, overlay } from "./revision.ts";
import { emptyHint, search, validateSearch } from "./search.ts";
import { fillVectors } from "./semantic.ts";
import { embeddingKey } from "./vectors.ts";

const fullSHA = /^[0-9a-f]{40}$/;

// Validate the entire invocation before resolving Git objects, credentials or PostgreSQL.
export function prepare(command: "index" | "search" | "flows", args: string[]) {
  if (command === "flows") {
    const [ref, head] = args;
    const usage =
      "Usage: npm run flows -- origin/main|TARGET_SHA HEAD_SHA. Use full 40-character lowercase commit SHAs.";
    if (!ref || (ref !== "origin/main" && !fullSHA.test(ref)))
      throw new SetupError(`Invalid TARGET_SHA. ${usage}`);
    if (!head || !fullSHA.test(head)) throw new SetupError(`Invalid HEAD_SHA. ${usage}`);
    if (args.length !== 2) throw new SetupError(usage);
    return (db: Client) => {
      const git = new LandingGit();
      const { target, base } = resolvePair(git, ref, head, "TARGET_SHA");
      console.error(`Planning flows for ${base} → ${head} locally…`);
      return planFlows(db, git, target, base, head);
    };
  }
  const semantic = args.at(-1) === "--embed";
  const params = semantic ? args.slice(0, -1) : args;
  const [first, second] = params;
  if (command === "search") {
    if (params.length !== 2 || !first || second === undefined)
      throw new SetupError(
        'Usage: npm run search -- SHA "path, symbol or words" [--embed]. Get the full SHA from npm run index.',
      );
    validateSearch(first, second);
    const key = semantic ? embeddingKey() : undefined;
    return (db: Client) => search(db, first, second, key);
  }
  const usage =
    "Usage: npm run index -- [origin/main|BASE_SHA [HEAD_SHA]] [--embed]. Use full 40-character lowercase commit SHAs.";
  if (params.length > 2) throw new SetupError(usage);
  if (first !== undefined && first !== "origin/main" && !fullSHA.test(first))
    throw new SetupError(`Invalid BASE_SHA. ${usage}`);
  if (second !== undefined && !fullSHA.test(second))
    throw new SetupError(`Invalid HEAD_SHA. ${usage}`);
  const key = semantic ? embeddingKey() : undefined;
  return (db: Client) => indexPair(db, new LandingGit(), first ?? "origin/main", second, key);
}

function resolvePair(
  git: LandingGit,
  ref: string,
  head: string | undefined,
  field: "BASE_SHA" | "TARGET_SHA",
) {
  function pin(value: string, field: "BASE_SHA" | "TARGET_SHA" | "HEAD_SHA") {
    try {
      return git.pin(value);
    } catch (error) {
      if (!(error instanceof SetupError)) throw error;
      throw new SetupError(
        `Cannot resolve ${field}. Check the local landing repository and confirm the commit is available locally.`,
      );
    }
  }
  const target = pin(ref, field);
  const pinned = head ? pin(head, "HEAD_SHA") : undefined;
  const base = pinned ? git.mergeBase(target, pinned) : target;
  return { target, base, pinned };
}

export async function indexPair(
  db: Client,
  git: LandingGit,
  ref: string,
  head?: string,
  key?: string,
) {
  const { target, base, pinned } = resolvePair(git, ref, head, "BASE_SHA");
  async function local(sha: string) {
    console.error(`Indexing ${sha} locally…`);
    return transaction(db, () => buildRevision(db, git, sha));
  }
  const original = await local(base);
  const changed = pinned && pinned !== base ? await local(pinned) : undefined;
  const selected = changed ?? original;
  const next = selected.chunks ? `npm run search -- ${selected.sha} sharedPreference` : emptyHint;

  async function summary({ entries: _, ...result }: typeof original) {
    if (!key || !result.chunks) return result;
    console.error(`Local revision saved. Filling missing embeddings for ${result.sha}…`);
    return { ...result, embedded: await fillVectors(db, result.sha, key) };
  }
  const saved = await summary(original);
  if (!pinned) return { base: saved, next };
  const planCommand = `npm run flows -- ${target} ${pinned}`;
  if (!changed) {
    return {
      target,
      base: saved,
      head: { ...saved, parsed: 0, ...("embedded" in saved ? { embedded: 0 } : {}) },
      changes: { added: [], modified: [], deleted: [] },
      planCommand,
      next,
    };
  }
  return {
    target,
    base: saved,
    head: await summary(changed),
    changes: overlay(original.entries, changed.entries),
    planCommand,
    next,
  };
}
