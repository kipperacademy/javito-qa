import { isUtf8 } from "node:buffer";
import crypto from "node:crypto";
import type { LandingGit } from "../index/git.ts";
import { eligible } from "../index/privacy.ts";
import { UnsupportedInput, validateDependencies, workspace } from "./dependencies.ts";

export { UnsupportedInput };

const workspaceManifest = `${workspace}/package.json`;

// Offline only, including the implementation behind npm's workspace link.
const buildPins = new Map([
  [
    "scripts/domutils-compat/index.js",
    "8a500d3faeca2f9028b328c2a87a50b05e5e15ffb2a0ba2241182f1c0f01a14a",
  ],
  [
    "scripts/build/live-covers.ts",
    "d08d0240e5abcf21ac5aaa782fb3bcfd7cda6615a9a9546393a1eec6029a4163",
  ],
  [
    "scripts/ci/audit-dictionary.ts",
    "480d9e5a5a9f32356c1a87edc8531549178d731c716672fda630cdb0adb0e9fe",
  ],
  [
    "src/modules/company-leads/ConsultationButton.astro",
    "26dc7275f3ff1b9d680d9bfa1d6c16615575fd5c9943b8a22448aa458ed396eb",
  ],
  [
    "src/modules/company-leads/Experience.astro",
    "3889287ea4b87c0ef9f9381afc386276d017a2d4489e0e965489e45e28da1b88",
  ],
  [
    "src/modules/company-leads/PoraCase.astro",
    "b1663c63f9964d069af83b209367a43c5e6b9db8ed801c9b341c2840ae050d2e",
  ],
  [
    "public/assets/materials/setup/codex-instalado.webp",
    "9f0cc49e89e872a553977e5410c1a29df463a3525d7535d39dac0e7a0feeec52",
  ],
  [
    "public/assets/materials/setup/codex-login.webp",
    "b2c5e64520dc130c047334c355f07255ae3b327c4203c7476eecca04e4389122",
  ],
]);

// The head's analytics tests render these two SQL templates against synthetic data.
const acquisitionPins = new Map([
  [
    "tests/analytics/acquisition-report.test.ts",
    "9a017dee87d415c4897123fc390f02dd9a905cafea3f6a8e657217434324fc69",
  ],
  [
    "scripts/landing-acquisition.ts",
    "6e9930cfb91fc5c4bf8d02d5ff01ae7cee8e47a03187e2e3129533236630cd2d",
  ],
  [
    "infra/posthog/landing_acquisition.sql",
    "771973c04319fb9da5a0b71b11be10a3b1a4d56d2ef7c519e9f4ae141b916265",
  ],
  [
    "infra/posthog/landing_traffic_quality.sql",
    "1831c145777030bbf9d26908825486a9d621fc649c82251a054eccaac31bb738",
  ],
]);

// inventory.ts reads the design table; load.ts reads the index and all 101 entries.
// Bind the sorted paths before reading blobs, then the sorted [path, SHA-256] pairs.
const inventoryPath = "docs/design/dicionario-de-ia.md";
function dictionaryInput(path: string) {
  return (
    path === inventoryPath ||
    path === "content/dictionary/source-index.json" ||
    path.startsWith("content/dictionary/entries/")
  );
}
const dictionaryPaths = "b12e2b63d5a51a0dcb19cdc91295b761f77ac577b17a25db9a1636aaf60c39e3";
const dictionaryDigest = "4bb690cf6ca70744049bce95a35482e1d72933225b41f627d35e4478e9c77c43";

// Older branches predate the skills catalog and release pipeline. Transfer
// these inputs only when present; require them when the project uses them.
const skills = "content/skills.json";
const releaseHelpers = [
  "scripts/build/current-release.ts",
  "scripts/build/published-snapshot.ts",
  "scripts/build/uploaded-images.ts",
];
const required = new Set([
  "astro.config.mjs",
  "playwright.config.ts",
  "tsconfig.json",
  "vitest.config.ts",
  "content/assets.json",
  "content/published.json",
  "content/source/video-credits.json",
  "scripts/env.mjs",
  "scripts/serve.mjs",
  "scripts/build/bundle-inventory.mjs",
  "scripts/build/finalize.ts",
  "scripts/build/prepare.ts",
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

function pinError(group: "dictionary" | "build" | "acquisition") {
  return new UnsupportedInput(
    `Missing, changed or unsupported ${group} inputs. A maintainer must review the offline pins before QA.`,
  );
}

function unsupported() {
  return new UnsupportedInput(
    "Unsafe or unsupported landing QA input. Review the tracked build inputs.",
  );
}

function selected(path: string): boolean {
  if (
    path === "package.json" ||
    path === "package-lock.json" ||
    path === workspaceManifest ||
    buildPins.has(path) ||
    acquisitionPins.has(path) ||
    dictionaryInput(path) ||
    required.has(path) ||
    path === skills ||
    releaseHelpers.includes(path) ||
    path === "content/publication.json"
  )
    return true;
  if (path.startsWith("scripts/domutils-compat/")) throw unsupported();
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

// Mirror src/modules/dictionary/inventory.ts only after pinning and validating the
// original. Design links and editorial notes are not required in the offline VM.
function inventory(content: Buffer) {
  let groups = 0;
  let rows = 0;
  const lines = content
    .toString()
    .split(/\r?\n/)
    .filter((line) => {
      if (/^### .+ · \d+$/.test(line)) groups++;
      else if (groups && /^\| [^|]+ \| [^|]+ \| [^|]+\? \|$/.test(line)) rows++;
      else return false;
      return true;
    });
  if (groups !== 8 || rows !== 101 || lines.some((line) => /https?:\/\//i.test(line)))
    throw unsupported();
  return Buffer.from(`${lines.join("\n")}\n`);
}

type Input = { path: string; content: Buffer };

export function inputs(git: LandingGit, sha: string) {
  const paths = new Map<string, string>();
  const dictionary: string[] = [];
  for (const { path, id, regular } of git.tree(sha)) {
    if (!selected(path)) continue;
    if (!regular || paths.has(path)) throw unsupported();
    if (dictionaryInput(path) && dictionary.push(path) > 103) throw pinError("dictionary");
    paths.set(path, id);
  }
  if (
    dictionary.length &&
    crypto.hash("sha256", JSON.stringify(dictionary.sort())) !== dictionaryPaths
  )
    throw pinError("dictionary");
  const blobs = git.binaryBlobs([...paths.values()]);
  const dependencies: Input[] = [];
  const files: Input[] = [];
  function dependency(path: string) {
    const content = blobs.get(paths.get(path) ?? "");
    if (!content)
      throw new UnsupportedInput(
        `Missing ${path}. Commit the npm manifests and lockfile before QA.`,
      );
    validate(path, content);
    dependencies.push({ path, content });
    paths.delete(path);
    return content;
  }
  const root = dependency("package.json");
  const lockfile = dependency("package-lock.json");
  const child = paths.has(workspaceManifest) ? dependency(workspaceManifest) : undefined;
  validateDependencies(root, lockfile, child);
  const acquisition =
    [...acquisitionPins.keys()].some((path) => paths.has(path)) ||
    paths.has("tests/analytics/acquisition-cli.test.ts") ||
    paths.has("tests/analytics/traffic-quality.test.ts");
  if (child) {
    function digest(path: string) {
      const content = blobs.get(paths.get(path) ?? "");
      return content && crypto.hash("sha256", content);
    }
    for (const [path, expected] of acquisition ? [...buildPins, ...acquisitionPins] : buildPins) {
      if (digest(path) !== expected)
        throw pinError(acquisitionPins.has(path) ? "acquisition" : "build");
    }
    const entries = dictionary.map((path) => [path, digest(path)]);
    if (crypto.hash("sha256", JSON.stringify(entries)) !== dictionaryDigest)
      throw pinError("dictionary");
  } else if (
    dictionary.length ||
    acquisition ||
    [...buildPins.keys()].some((path) => paths.has(path))
  )
    throw unsupported();
  const needed = new Set(required);
  if (paths.has("src/modules/skills/catalog.ts")) needed.add(skills);
  const prepare = blobs.get(paths.get("scripts/build/prepare.ts") ?? "")?.toString();
  if (
    releaseHelpers.some((path) => paths.has(path)) ||
    /\.\/(?:current-release|published-snapshot|uploaded-images)\b/.test(prepare ?? "")
  )
    for (const path of releaseHelpers) needed.add(path);
  for (const path of needed) {
    if (!paths.has(path)) throw new UnsupportedInput(`Missing required landing QA input: ${path}.`);
  }
  for (const [path, id] of paths) {
    const content = blobs.get(id);
    if (!content) throw unsupported();
    validate(path, content);
    files.push({ path, content: path === inventoryPath ? inventory(content) : content });
  }
  return { dependencies, files, lockDigest: crypto.hash("sha256", lockfile) };
}
