import { visit } from "jsonc-parser";
import { SetupError } from "../config.ts";
import { sanitize } from "./privacy.ts";
import { astro, css, type Emit, script } from "./syntax.ts";

interface Chunk {
  kind: string;
  symbol: string;
  start: number;
  end: number;
  text: string;
}

const lineBreaks = (text: string) => text.split("\n").length - 1;

export const chunkLimit = 50_000;

function split(
  chunks: Chunk[],
  limit: number,
  kind: string,
  name: string,
  source: string,
  line: number,
  entityEnd?: number,
) {
  const symbol = sanitize(name).slice(0, 160).toWellFormed();
  const bytes = Buffer.from(source);
  for (let offset = 0; offset < bytes.length; ) {
    let end = Math.min(offset + 3500, bytes.length);
    if (end < bytes.length) {
      const newline = bytes.subarray(offset, end).lastIndexOf(10);
      if (newline >= 0) end = offset + newline + 1;
      else while (((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    }
    const part = bytes.toString("utf8", offset, end);
    const text = part.trim();
    if (text) {
      // Projected JSON text has no one-to-one correspondence with the original lines.
      const start = entityEnd ? line : line + lineBreaks(part.slice(0, part.indexOf(text)));
      if (chunks.length >= limit)
        throw new SetupError(
          "Revision exceeds 50,000 chunks. Inspect the pinned tree before retrying.",
        );
      chunks.push({ kind, symbol, text, start, end: entityEnd ?? start + lineBreaks(text) });
    }
    if (!entityEnd) line += lineBreaks(part);
    offset = end;
  }
}

function published(source: string, emit: Emit) {
  // Only direct string fields of entities in the snapshot's top-level collections.
  const collections = new Set(["courses", "lessons", "quizzes", "topics"]);
  let entity: { start: number; title?: string; slug?: string; summary?: string } | undefined;
  let depth = 0;
  visit(
    source,
    {
      onObjectBegin(_offset, _length, line, _column, path) {
        depth++;
        if (depth !== 3) return;
        const [collection, index] = path();
        if (
          typeof collection === "string" &&
          collections.has(collection) &&
          typeof index === "number"
        )
          entity = { start: line + 1 };
      },
      onArrayBegin() {
        depth++;
      },
      onArrayEnd() {
        depth--;
      },
      onLiteralValue(value, _offset, _length, _line, _column, path) {
        if (depth !== 3 || !entity || typeof value !== "string") return;
        const key = path()[2];
        if (key === "title" || key === "slug" || key === "summary") entity[key] = sanitize(value);
      },
      onObjectEnd(_offset, _length, line) {
        if (depth === 3 && entity) {
          const { title, slug, summary, start } = entity;
          if (title || slug || summary)
            emit(
              "entity",
              slug || title || "entity",
              JSON.stringify({ title, slug, summary }),
              start,
              line + 1,
            );
          entity = undefined;
        }
        depth--;
      },
      onError() {
        throw new SyntaxError("Invalid published snapshot");
      },
    },
    { disallowComments: true },
  );
}

function markdown(source: string, emit: Emit) {
  const lines = source.split("\n");
  let start = 0;
  let symbol = "document";
  let fence = "";
  for (const [i, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = "";
    }
    const heading = !fence && /^ {0,3}#{1,6}[ \t]+(.+)/.exec(line)?.[1];
    if (heading) {
      emit("section", symbol, lines.slice(start, i).join("\n"), start + 1);
      symbol = heading.trim();
      start = i;
    }
  }
  emit("section", symbol, lines.slice(start).join("\n"), start + 1);
}

export async function parseFile(
  path: string,
  source: string,
  limit = chunkLimit,
): Promise<{ chunks: Chunk[]; imports: string[] }> {
  const chunks: Chunk[] = [];
  const imports = new Set<string>();
  const emit: Emit = (...args) => split(chunks, limit, ...args);
  const dependency = (specifier: string) => {
    if (/^\.\.?\//.test(specifier) && !/\p{Cc}/u.test(specifier)) imports.add(specifier);
  };
  const snapshot = /(?:^|\/)published\.json$/i.test(path);
  try {
    if (snapshot) published(source, emit);
    else if (/\.astro$/i.test(path)) astro(source, dependency, emit);
    else if (/\.css$/i.test(path)) css(source, dependency, emit);
    else if (/\.mdx?$/i.test(path)) markdown(source, emit);
    else if (/\.[cm]?[jt]sx?$/i.test(path)) script(path, source, dependency, emit);
  } catch (error) {
    if (error instanceof SetupError) throw error;
    chunks.length = 0;
    imports.clear();
  }
  if (!snapshot && !chunks.length) emit("file", path, source, 1);
  return { chunks, imports: [...imports] };
}
