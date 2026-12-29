import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { devNull, homedir } from "node:os";
import { join, resolve } from "node:path";
import { SetupError } from "../config.ts";
import { eligible } from "./privacy.ts";

const oid = /^[a-f0-9]{40}$/;
const maxBlobBytes = 1024 * 1024;
const maxTotalBytes = 32 * maxBlobBytes;
const batchSize = 32;

// Accept short local names only, never revision syntax, namespaces or abbreviated IDs.
function localBranch(ref: string) {
  return (
    !/^(?:refs\/|origin\/|[A-Fa-f0-9]{4,}$|[A-Z_]+_HEAD$)/.test(ref) &&
    !ref.includes("..") &&
    ref
      .split("/")
      .every(
        (part) =>
          /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) &&
          !part.endsWith(".") &&
          !part.endsWith(".lock"),
      )
  );
}

function gitError() {
  return new SetupError(
    "Cannot read local landing Git objects. Check the repository and pinned revisions.",
  );
}

export class TransferLimit extends SetupError {}

export class LandingGit {
  readonly #directory: string;

  constructor(directory = join(homedir(), "kipperacademy-landing")) {
    this.#directory = resolve(directory);
  }

  #read(args: string[], input?: string): Buffer {
    try {
      return execFileSync(
        "git",
        [
          "-C",
          this.#directory,
          "--git-dir=.git",
          "--work-tree=.",
          "--no-replace-objects",
          "-c",
          `core.hooksPath=${devNull}`,
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        {
          input,
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 30_000,
          maxBuffer: maxTotalBytes + batchSize * 128,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: devNull,
            GIT_GRAFT_FILE: devNull,
            GIT_ALLOW_PROTOCOL: "",
            GIT_NO_LAZY_FETCH: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
        },
      );
    } catch {
      throw gitError();
    }
  }

  // Check exact object types (no tag peeling) and sizes before requesting any payload.
  #sizes(ids: string[], type: "commit" | "blob") {
    if (ids.some((id) => !oid.test(id)))
      throw new SetupError("Expected a full lowercase Git object ID.");
    const rows = this.#read(["cat-file", "--batch-check"], `${ids.join("\n")}\n`)
      .toString()
      .split("\n");
    return ids.map((id, index) => {
      const [hash, kind, size] = rows[index]?.split(" ") ?? [];
      if (hash !== id || kind !== type || !Number.isSafeInteger(Number(size))) throw gitError();
      return { id, size: Number(size) };
    });
  }

  pin(ref: string): string {
    if (ref !== "origin/main" && !oid.test(ref))
      throw new SetupError("Expected a full lowercase Git object ID.");
    return this.resolveCommit(ref);
  }

  resolveCommit(ref: string): string {
    let name: string | undefined;
    if (ref === "HEAD") name = "HEAD";
    else if (ref === "origin/main") name = "refs/remotes/origin/main";
    else if (!oid.test(ref)) {
      if (!localBranch(ref))
        throw new SetupError(
          "Expected HEAD, origin/main, a short local branch name or a full lowercase commit SHA.",
        );
      name = `refs/heads/${ref}`;
    }
    try {
      const sha = name
        ? this.#read(["show-ref", "--verify", "--hash", name]).toString().trim()
        : ref;
      this.#sizes([sha], "commit");
      return sha;
    } catch {
      throw new SetupError(`Cannot resolve ${ref} to a commit in the local landing repository.`);
    }
  }

  mergeBase(base: string, head: string): string {
    this.#sizes([base, head], "commit");
    let sha: string;
    try {
      sha = this.#read(["merge-base", "--all", base, head]).toString().trim();
    } catch {
      throw new SetupError("Cannot find a common Git merge base in the local landing repository.");
    }
    if (!oid.test(sha)) throw new SetupError("Expected a unique Git merge base.");
    return sha;
  }

  // The index deliberately excludes some paths. Count those changes without
  // exposing names or reading blobs. Include mode changes and both rename ends.
  changes(base: string, head: string) {
    if (!oid.test(base) || !oid.test(head)) throw gitError();
    const fields = this.#read([
      "diff-tree",
      "--raw",
      "-r",
      "-z",
      "--no-renames",
      "--no-commit-id",
      "--ignore-submodules=none",
      "--no-ext-diff",
      "--no-textconv",
      base,
      head,
      "--",
    ])
      .toString()
      .split("\0");
    let excluded = 0;
    const excludedPaths = new Set<string>();
    const paths = new Map<string, string>();
    for (let i = 0; i < fields.length - 1; i += 2) {
      const status = fields[i]?.at(-1);
      const path = fields[i + 1];
      if (!status || !"ADMT".includes(status) || !path) throw gitError();
      if (!eligible(path)) excluded++;
      else if (!/^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(fields[i] ?? "")) {
        // The regular side may still appear as an importer in the other tree.
        excluded++;
        excludedPaths.add(path);
      } else paths.set(path, status);
    }
    return { paths, excluded, excludedPaths };
  }

  // Preserve even nonregular entries and filenames containing newlines. QA must
  // distinguish an unsupported input from a file outside its allowlist.
  *tree(sha: string) {
    this.#sizes([sha], "commit");
    const entries = this.#read(["ls-tree", "--full-tree", "-rz", sha]).toString();
    for (let start = 0; start < entries.length; ) {
      const end = entries.indexOf("\0", start);
      if (end < 0) throw gitError();
      const match = /^(\d+ \w+) ([a-f0-9]{40})\t(.+)$/s.exec(entries.slice(start, end));
      if (!match?.[2] || !match[3]) throw gitError();
      const regular = match[1] === "100644 blob" || match[1] === "100755 blob";
      yield { path: match[3], id: match[2], regular };
      start = end + 1;
    }
  }

  manifest(sha: string): Map<string, string> {
    const files = new Map<string, string>();
    for (const { path, id, regular } of this.tree(sha)) {
      if (regular && eligible(path)) files.set(path, id);
    }
    return files;
  }

  *#batch(batch: { id: string; size: number }[]) {
    const input = batch.map(({ id }) => `${id}\n`).join("");
    const output = this.#read(["cat-file", "--batch"], input);
    let offset = 0;
    for (const { id, size } of batch) {
      const header = `${id} blob ${size}\n`;
      const body = offset + header.length;
      const end = body + size;
      if (output.toString("ascii", offset, body) !== header || output[end] !== 10) throw gitError();
      yield [id, output.subarray(body, end)] as const;
      offset = end + 1;
    }
  }

  // Unlike the searchable index, a build needs every byte of every file. Count
  // aliases at their full materialized size before fetching unique payloads.
  binaryBlobs(ids: string[]): Map<string, Buffer> {
    if (ids.length > 5_000) throw new TransferLimit("QA inputs exceed the 5,000 file limit.");
    const blobs = new Map<string, Buffer>();
    if (!ids.length) return blobs;
    const unique = new Map<string, { id: string; size: number }>();
    let total = 0;
    for (const blob of this.#sizes(ids, "blob")) {
      total += blob.size;
      if (blob.size > 10 * 1024 * 1024 || total > maxTotalBytes)
        throw new TransferLimit("QA inputs exceed 10 MiB per file or 32 MiB in total.");
      unique.set(blob.id, blob);
    }
    const objects = [...unique.values()];
    for (let start = 0; start < objects.length; start += batchSize) {
      for (const [id, bytes] of this.#batch(objects.slice(start, start + batchSize)))
        blobs.set(id, bytes);
    }
    return blobs;
  }

  blobs(ids: string[], limit = maxBlobBytes): Map<string, string> {
    const unique = [...new Set(ids)];
    const texts = new Map<string, string>();
    let total = 0;
    for (let start = 0; start < unique.length; start += batchSize) {
      const group = unique.slice(start, start + batchSize);
      const batch = this.#sizes(group, "blob").filter(
        ({ size }) => size <= Math.min(limit, maxBlobBytes),
      );
      if (!batch.length) continue;
      for (const { size } of batch) total += size;
      if (total > maxTotalBytes)
        throw new SetupError("Requested Git blobs exceed the 32 MiB limit.");
      for (const [id, bytes] of this.#batch(batch)) {
        if (
          !isUtf8(bytes) ||
          bytes.some((b) => b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13)
        )
          continue;
        const text = bytes.toString();
        if (
          text.startsWith("version https://git-lfs.github.com/spec/v1") ||
          /-----BEGIN [A-Z ]*PRIVATE KEY/.test(text)
        )
          continue;
        texts.set(id, text);
      }
    }
    return texts;
  }
}
