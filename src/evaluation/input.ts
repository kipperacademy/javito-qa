import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { SetupError } from "../config.ts";

const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/);
const text = z
  .string()
  .max(32768)
  .refine(
    (s) => s.trim() && s.isWellFormed() && !s.includes("\0"),
    "nonblank Unicode text without NUL",
  );
const metadata = {
  origin: z.enum(["internal", "fixture", "replay"]),
  mode: z.enum(["smoke", "full"]),
  dataset: z.string().regex(/^[0-9a-f]{64}$/),
  engine: label,
  environment: label,
  reviewer: z.strictObject({
    version: label,
    model: label,
    prompt: label,
    retrieval: label,
    tools: label,
    change: label,
  }),
};
// Stop at the first invalid element instead of building a Zod issue per
// nested match. Enforce limits before walking (or copying) oversized arrays.
function list<T extends z.ZodType>(schema: T, min = 0, max = 1000) {
  return z.unknown().transform((value, ctx): z.output<T>[] => {
    if (!Array.isArray(value) || value.length < min || value.length > max) {
      ctx.addIssue({ code: "custom", message: `an array of ${min}–${max} items` });
      return z.NEVER;
    }
    const items: z.output<T>[] = [];
    for (const [i, entry] of value.entries()) {
      const parsed = schema.safeParse(entry);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        if (first) ctx.addIssue({ ...first, path: [i, ...first.path] });
        return z.NEVER;
      }
      items.push(parsed.data);
    }
    return items;
  });
}

const common = {
  id: label,
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  review: list(text),
};
const martian = z.strictObject({
  ...common,
  gold: list(
    z.strictObject({
      id: label,
      category: z.enum([
        "bug",
        "security",
        "concurrency",
        "data",
        "api",
        "perf",
        "test_gap",
        "doc_defect",
        "style",
        "speculative",
      ]),
      critical: z.boolean(),
    }),
    1,
  ),
  issues: list(z.strictObject({ id: label, text, matches: list(label) })),
});
const result = z.enum(["pass", "fail", "error"]);
const crab = z.strictObject({
  ...common,
  checks: list(
    z.strictObject({
      id: label,
      kind: z.enum(["behavioral", "structural", "unclassified"]),
      original: result,
      human: result,
      candidate: result.nullable(),
    }),
    1,
  ),
});
const envelope = z.discriminatedUnion("suite", [
  z.strictObject({
    ...metadata,
    suite: z.literal("martian"),
    cases: list(martian, 1, 2000),
  }),
  z.strictObject({ ...metadata, suite: z.literal("crab"), cases: list(crab, 1, 2000) }),
]);
export type Input = z.infer<typeof envelope>;
export type Case = Input["cases"][number];

function unique(ids: string[], field: string) {
  const set = new Set(ids);
  if (set.size !== ids.length)
    throw new SetupError(`Duplicate ${field}: use unique IDs. Correct the file and retry.`);
  return set;
}

export function validate(value: unknown): Input {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.at(-1);
    // Unknown keys may themselves contain private data. Point at the key by
    // position in the parsed object rather than copying it into the diagnostic.
    if (issue?.code === "unrecognized_keys" && issue.keys[0] !== undefined) {
      const parent = issue.path.reduce<unknown>(
        (item, key) => (item && typeof item === "object" ? Reflect.get(item, key) : null),
        value,
      );
      const index = Object.keys(parent ?? {}).indexOf(issue.keys[0]);
      throw new SetupError(
        `Invalid ${issue.path.join(".") || "evaluation"}: expected only documented fields. Remove unexpected field #${index + 1} in parsed key order. See docs/evaluation.md and retry.`,
      );
    }
    const expected =
      field === "dataset"
        ? "64 lowercase hex characters"
        : field === "revision"
          ? "40 lowercase hex characters"
          : field === "suite"
            ? "martian or crab"
            : field === "mode"
              ? "smoke or full"
              : field === "origin"
                ? "internal, fixture or replay"
                : issue?.code === "invalid_format"
                  ? "an ASCII ID of 1–128 characters"
                  : issue?.message.replace(/^[^:]+: expected /, "");
    throw new SetupError(
      `Invalid ${issue?.path.join(".") || "evaluation"}: expected ${expected}. See docs/evaluation.md, correct the file and retry.`,
    );
  }
  const input = parsed.data;
  unique(
    input.cases.map((c) => c.id),
    "cases.id",
  );
  for (const [i, c] of input.cases.entries()) {
    const path = `cases.${i}`;
    if ("gold" in c) {
      const ids = unique(
        c.gold.map((g) => g.id),
        `${path}.gold.id`,
      );
      unique(
        c.issues.map((issue) => issue.id),
        `${path}.issues.id`,
      );
      if (c.review.length && !c.issues.length)
        throw new SetupError(
          `Invalid ${path}.issues: expected independent judgments for a nonempty review. Correct the file and retry.`,
        );
      if (!c.review.length && c.issues.length)
        throw new SetupError(
          `Invalid ${path}.issues: expected [] for an empty review. Correct the file and retry.`,
        );
      for (const [j, issue] of c.issues.entries()) {
        const field = `${path}.issues.${j}.matches`;
        unique(issue.matches, field);
        if (issue.matches.some((id) => !ids.has(id)))
          throw new SetupError(
            `Invalid ${field}: expected golden IDs from this case. Correct the file and retry.`,
          );
      }
    } else {
      unique(
        c.checks.map((check) => check.id),
        `${path}.checks.id`,
      );
      if (input.origin !== "replay" && c.checks.some((check) => check.kind === "unclassified"))
        throw new SetupError(
          `Invalid ${path}.checks.kind: expected behavioral or structural outside upstream replay. Correct the file and retry.`,
        );
      if (!c.review.length && c.checks.some((check) => check.candidate !== null))
        throw new SetupError(
          `Invalid ${path}.checks.candidate: expected null for an empty review. Correct the file and retry.`,
        );
    }
  }
  return input;
}

export function readInput(path: string) {
  let value: unknown;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error();
      const data = Buffer.alloc(stat.size + 1);
      const size = readSync(fd, data);
      if (size !== stat.size) throw new Error();
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size)));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new SetupError(
        "Invalid evaluation FILE syntax. Supply a regular UTF-8 JSON file up to 8 MiB. Correct the JSON and retry.",
      );
    throw new SetupError(
      "Cannot read evaluation FILE. Supply a regular UTF-8 JSON file up to 8 MiB, not a symlink. See docs/evaluation.md and retry.",
    );
  }
  return validate(value);
}
