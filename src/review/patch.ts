import { diffLines } from "diff";
import type { LandingGit } from "../index/git.ts";
import { eligible, sanitize, sanitizeSource } from "../index/privacy.ts";

type Line = { path: string; side: "head" | "base"; line: number; text: string };

// Classify deployment identifiers as token fields before the full-source pass,
// so even typed, multiline defaults are hidden by the existing initializer parser.
function classify(text: string) {
  return text.replace(
    /\b(?:vercel_(?:\w{1,64}_)?(?:id|key|token)|ai_gateway_(?:api_)?key)\b/gi,
    "VERCEL_TOKEN",
  );
}

function maskProviders(text: string) {
  return text.replace(/(?:vcp_|vck_|vercel_|npm_|whsec_)[\w-]+/gi, "[REDACTED]");
}

export function scrub(text: string): string {
  // A partial context chunk has no reliable end for an initializer.
  const classified = classify(text).replace(
    /\bVERCEL_TOKEN["']?\s*[:=](?![=>])[\s\S]*/i,
    "[REDACTED]",
  );
  return maskProviders(sanitize(classified));
}

function project(path: string, raw: string, local: boolean) {
  if (!raw) return [];
  const safe = maskProviders(sanitizeSource(path, classify(raw), local ? "retain" : "mask"));
  if (!safe || safe.endsWith("\n") !== raw.endsWith("\n")) return;
  const lines = safe.split(/\r?\n/);
  if (lines.length !== raw.split("\n").length) return;
  if (raw.endsWith("\n")) lines.pop();
  return lines;
}

function changedLines(
  path: string,
  before: string,
  after: string,
  local: boolean,
): Line[] | undefined {
  for (const raw of [before, after]) {
    if (Buffer.byteLength(raw) > 256 * 1024 || /\r(?!\n)|[\f\u2028\u2029]/.test(raw)) return;
    const rows = raw.split("\n");
    if (rows.length > 10_000 || rows.some((line) => Buffer.byteLength(line) > 4096)) return;
  }
  // Do not diff the sanitized text: two different source lines can mask to
  // identical text, which would move an anchor onto an unchanged occurrence.
  const diff = diffLines(before, after, { maxEditLength: 1024 });
  if (!diff) return;
  const base = project(path, before, local);
  const head = project(path, after, local);
  if (!base || !head) return;
  if (base.length === head.length && base.every((line, i) => line === head[i])) return;

  const lines: Line[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  for (const { added, removed, count } of diff) {
    if (added || removed) {
      const side = added ? "head" : "base";
      const start = added ? newIndex : oldIndex;
      const source = added ? head : base;
      for (let i = start; i < start + count; i++) {
        const text = source[i];
        if (text === undefined || Buffer.byteLength(text) > 4096) return;
        lines.push({ path, side, line: i + 1, text });
      }
    }
    if (!added) oldIndex += count;
    if (!removed) newIndex += count;
  }
  if (oldIndex !== base.length || newIndex !== head.length) return;
  if (lines.some(({ text }) => text.replaceAll("[REDACTED]", "").trim())) return lines;
  // A real blank-line edit is distinct from an initializer masked to empty rows.
  if (diff.every((part) => !(part.added || part.removed) || !part.value.trim())) return lines;
}

export function patch(
  git: LandingGit,
  base: string,
  head: string,
  changes: ReturnType<LandingGit["changes"]>,
  local = false,
): { lines: Line[]; omittedFiles: number } {
  const lines: Line[] = [];
  // The caller reports changes.excluded separately. Admit whole files only.
  let omittedFiles = changes.paths.size;
  let remaining = 320 * 1024 - Buffer.byteLength(JSON.stringify({ lines, omittedFiles }));
  const oldFiles = git.manifest(base);
  const newFiles = git.manifest(head);
  const files = [];
  for (const [path, status] of changes.paths) {
    if (path === "content/published.json" || !eligible(path) || scrub(path) !== path) continue;
    const oldId = oldFiles.get(path);
    const newId = newFiles.get(path);
    if (oldId === newId || status !== (!oldId ? "A" : !newId ? "D" : "M")) continue;
    files.push({ path, oldId, newId });
    if (files.length === 128) break;
  }

  // At most 32 quarter-MiB blobs per read, including both sides of replacements.
  for (let start = 0; start < files.length; start += 16) {
    const batch = files.slice(start, start + 16);
    const blobs = git.blobs(
      batch.flatMap(({ oldId, newId }) => [oldId, newId]).filter((id) => id !== undefined),
      256 * 1024,
    );
    for (const { path, oldId, newId } of batch) {
      const before = oldId ? blobs.get(oldId) : "";
      const after = newId ? blobs.get(newId) : "";
      if (before === undefined || after === undefined) continue;
      let file: Line[] | undefined;
      try {
        file = changedLines(path, before, after, local);
      } catch {
        // A failed privacy pass must never fall back to the raw diff.
        continue;
      }
      if (!file) continue;
      const bytes = Buffer.byteLength(JSON.stringify(file));
      if (bytes > remaining) continue;
      remaining -= bytes;
      lines.push(...file);
      omittedFiles--;
    }
  }
  return { lines, omittedFiles };
}
