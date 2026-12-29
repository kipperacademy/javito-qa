import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import { SetupError } from "../config.ts";
import type { LandingGit } from "../index/git.ts";
import { eligible } from "../index/privacy.ts";

// Reviewed at bc75dddcab875fe8b6e5c00c79f7b3b52e560f75. Only these two
// byte-for-byte inputs may enter dependency preparation with registry access.
const lockDigest = "db9f7187ce48c698a6bf306f55abeccd545f3d64194ecced0d5d042cdeea0e9f";
const pins = new Map([
  ["package.json", "96569342519d9d7f62ae364078e0ec25a1d7ec704d1db5466e93cc62277a46fa"],
  ["package-lock.json", lockDigest],
]);

const required = new Set([
  "astro.config.mjs",
  "playwright.config.ts",
  "tsconfig.json",
  "vitest.config.ts",
  "content/assets.json",
  "content/published.json",
  "content/skills.json",
  "content/source/video-credits.json",
  "scripts/env.mjs",
  "scripts/serve.mjs",
  "scripts/build/bundle-inventory.mjs",
  "scripts/build/current-release.ts",
  "scripts/build/finalize.ts",
  "scripts/build/prepare.ts",
  "scripts/build/published-snapshot.ts",
  "scripts/build/uploaded-images.ts",
  "scripts/ci/audit-artifact.ts",
  "scripts/ci/bundle-budget.ts",
  "scripts/ci/evidence-redaction.mjs",
  "scripts/ci/playwright-setup.ts",
  "scripts/ci/preview-auth.mjs",
  "scripts/ci/sandboxed-chromium.mjs",
  "scripts/import/render-mermaid.mjs",
  "src/pages/index.astro",
  "src/modules/analytics/sdk-integrity.json",
  "src/modules/publishing/affected.ts",
  "src/modules/publishing/budgets.ts",
  "src/modules/publishing/build.ts",
  "src/modules/publishing/bundle-graph.ts",
  "tests/analytics/e2e/consent.spec.ts",
  "tests/landing/e2e/landing.spec.ts",
]);

function unsupported() {
  return new SetupError("Unsafe or unsupported landing QA input. Review the tracked build inputs.");
}

function selected(path: string): boolean {
  if (pins.has(path) || required.has(path) || path === "content/publication.json") return true;
  if (!/^(?:public|src|tests\/(?:analytics|landing))(?:\/|$)/.test(path)) return false;
  if (path.startsWith("tests/analytics/cross-host/") || path.startsWith("src/modules/publishing/"))
    return false;
  // The build consumes the rendered public images, not their editable diagrams.
  if (path === "src/modules/materials/tree.mmd" || path === "src/modules/materials/waves.mmd")
    return false;
  // Source declarations and the progress credential *implementation*, not env or key files.
  if (path === "src/env.d.ts" || path === "src/modules/progress/credential.ts") return true;
  if (path === "public/assets/courses/llms-agentes/tokens.svg") return true;
  if (path === "public/fonts/geist-mono-LICENSE" || path === "public/fonts/mona-sans-LICENSE")
    return true;
  if (path.length > 512 || path.split("/").some((part) => part.length > 255)) throw unsupported();
  const words = path.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  if (/(?:^|[./_-])(?:infra|cross-host|node_modules)(?:[./_-]|$)/i.test(words)) throw unsupported();
  if (path.startsWith("public/")) {
    if (
      !/^public\/(?:\w[\w-]*\/)*\w[\w-]*\.(?:ico|jpg|png|svg|webp|woff2)$/.test(path) ||
      /[./_-](?:agents?|claude|codex|instructions?|env|secrets?|credentials?|passwords?|private|tokens?|keys?|customers?|users?|exports?|backups?)[./_-]/i.test(
        words,
      )
    )
      throw unsupported();
  } else if (!eligible(path) || (path.startsWith("tests/") && !path.endsWith(".ts"))) {
    throw unsupported();
  }
  return true;
}

const signatures = new Map([
  ["ico", "\x00\x00\x01\x00"],
  ["jpg", "\xff\xd8\xff"],
  ["png", "\x89PNG\r\n\x1a\n"],
  ["webp", "RIFF"],
  ["woff2", "wOF2"],
]);

// Reject high-confidence credential markers rather than rewriting build bytes.
const secret =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|\b(?:sk-|[sr]k_(?:test|live)_|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA|npm_|vcp_|whsec_)[\w-]{6,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
const credential =
  /:\/\/[^\s/?#'"`@:]+:[^\s/?#'"`@]+@|\b(?:Bearer|Basic)\s+[\w.+/=~-]{6,}|(?:secret|password|passwd|(?:access|vercel|github|auth)_?token|private_?key)["']?\s*[:=]\s*["'`][^\s"'`]+|api_?key["']?\s*[:=]\s*["'`][^\s"'`]{8,}/i;

function validate(path: string, content: Buffer) {
  const bytes = content.toString("latin1");
  if (
    bytes.startsWith("version https://git-lfs.github.com/spec/v1") ||
    secret.test(bytes) ||
    credential.test(bytes)
  )
    throw unsupported();
  const signature = signatures.get(path.slice(path.lastIndexOf(".") + 1));
  if (signature) {
    if (!bytes.startsWith(signature) || (signature === "RIFF" && bytes.slice(8, 12) !== "WEBP"))
      throw unsupported();
  } else if (
    !isUtf8(content) ||
    content.some((b) => b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13)
  )
    throw unsupported();
}

type Input = { path: string; content: Buffer };

export function inputs(git: LandingGit, sha: string) {
  const paths = new Map<string, string>();
  for (const { path, id, regular } of git.tree(sha)) {
    if (!selected(path)) continue;
    if (!regular || paths.has(path)) throw unsupported();
    paths.set(path, id);
  }
  const blobs = git.binaryBlobs([...paths.values()]);
  const dependencies: Input[] = [];
  const files: Input[] = [];
  for (const [path, expected] of pins) {
    const content = blobs.get(paths.get(path) ?? "");
    if (!content || crypto.hash("sha256", content) !== expected)
      throw new SetupError(
        `Missing or changed ${path}. A maintainer must review and update the dependency pins before QA.`,
      );
    dependencies.push({ path, content });
  }
  for (const path of required) {
    if (!paths.has(path)) throw new SetupError(`Missing required landing QA input: ${path}.`);
  }
  for (const [path, id] of paths) {
    if (pins.has(path)) continue;
    const content = blobs.get(id);
    if (!content) throw unsupported();
    validate(path, content);
    files.push({ path, content });
  }
  return { dependencies, files, lockDigest };
}
