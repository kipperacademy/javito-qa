import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFile } from "../src/index/parse.ts";

async function assertChunks(
  path: string,
  source: string,
  expected: [kind: string, symbol: string, start: number, end: number][],
  imports: string[] = [],
) {
  const result = await parseFile(path, source);
  const lines = source.split("\n");
  assert.deepEqual(result.imports, imports);
  assert.deepEqual(
    result.chunks.toSorted((a, b) => a.start - b.start),
    expected.map(([kind, symbol, start, end]) => ({
      kind,
      symbol,
      start,
      end,
      text: lines
        .slice(start - 1, end)
        .join("\n")
        .trim(),
    })),
  );
}

test("parseFile cites TypeScript declarations and tracks only relative dependencies", async () => {
  await assertChunks(
    "src/module.ts",
    `import type { Option } from './types';
import 'fixture-package';

export async function run(option: Option) {
  return import('./action');
}
export { default as data } from '../data';`,
    [
      ["import", "'./types'", 1, 1],
      ["import", "'fixture-package'", 2, 2],
      ["declaration", "run", 4, 6],
      ["export", "'../data'", 7, 7],
    ],
    ["./types", "./action", "../data"],
  );
});

test("parseFile cites individual cases without duplicating the enclosing suite", async () => {
  await assertChunks(
    "tests/card.test.ts",
    `describe('card', () => {
  it('opens', () => {
    open()
  })
  test.each([1, 2])('closes %i', () => {})
})`,
    [
      ["test", "opens", 2, 4],
      ["test", "closes %i", 5, 5],
    ],
  );
});

test("parseFile keeps Astro block boundaries after multibyte text and a self-closing script", async () => {
  await assertChunks(
    "src/page.astro",
    `---
import Card from './Card.astro';
---
<Card>Olá 🌎</Card>
<script>
  import './activate';
</script>
<style>
  @import './theme.css';
</style>
<script src="./cart.js" />
<footer>Fim</footer>`,
    [
      ["frontmatter", "frontmatter", 1, 3],
      ["template", "template", 4, 4],
      ["script", "script", 5, 7],
      ["style", "style", 8, 10],
      ["script", "script", 11, 11],
      ["template", "template", 12, 12],
    ],
    ["./Card.astro", "./activate", "./theme.css", "./cart.js"],
  );
});

test("parseFile preserves CSS declarations on both sides of a nested rule", async () => {
  await assertChunks(
    "src/card.css",
    `@import url("./theme.css");
.card {
  display: grid;
  &:hover {
    color: blue;
  }
  padding: 1rem;
}`,
    [
      ["import", '@import url("./theme.css")', 1, 1],
      ["rule", ".card", 2, 3],
      ["rule", "&:hover", 4, 6],
      ["rule", ".card", 7, 8],
    ],
    ["./theme.css"],
  );
});

test("parseFile keeps fenced headings inside their Markdown section", async () => {
  await assertChunks(
    "docs/card.md",
    `Intro

# Usage
~~~md
## Example heading
~~~

## Options
Choose a card.
`,
    [
      ["section", "document", 1, 1],
      ["section", "Usage", 3, 6],
      ["section", "Options", 8, 9],
    ],
  );
});
