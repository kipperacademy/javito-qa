import { isDeepStrictEqual } from "node:util";
import { satisfies, valid, validRange } from "semver";
import { SetupError } from "../config.ts";
import type { inputs } from "./inputs.ts";

// The snapshot contains the head manifests too. A matching lock alone does
// not mean the base would run its own scripts and overrides.
export function sameDependencies(a: ReturnType<typeof inputs>, b: ReturnType<typeof inputs>) {
  return a.lockDigest === b.lockDigest && isDeepStrictEqual(a.dependencies, b.dependencies);
}

// A policy exclusion can disable base replay. Git I/O failures must abort instead.
export class UnsupportedInput extends SetupError {}
export const workspace = "scripts/domutils-compat";
const groups = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
type Fields = Record<string, unknown>;

// Never include untrusted names, URLs, parser diagnostics or values in CLI errors.
function check(ok: unknown, reason = "invalid npm metadata"): asserts ok {
  if (!ok)
    throw new UnsupportedInput(
      `Unsupported QA dependencies: ${reason}. Check the tracked manifests and regenerate package-lock.json with npm before retrying.`,
    );
}

function fields(value: unknown): Fields {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Fields;
}

function parse(bytes: Buffer, path: string) {
  try {
    return fields(JSON.parse(bytes.toString()));
  } catch {
    throw new UnsupportedInput(`Invalid ${path}. Expected a UTF-8 JSON object for QA.`);
  }
}

function packageName(name: unknown): asserts name is string {
  check(
    typeof name === "string" &&
      name.length <= 214 &&
      /^(?:@[\w-][\w.-]*\/)?[a-zA-Z0-9-][\w.-]*$/.test(name) &&
      name !== "node_modules",
    "invalid npm package name or install path",
  );
}

function registrySpec(name: string, value: unknown) {
  packageName(name);
  check(typeof value === "string" && value.length <= 512);
  let range = value;
  if (value.startsWith("npm:")) {
    const at = value.lastIndexOf("@");
    name = value.slice(4, at);
    packageName(name);
    range = value.slice(at + 1);
    check(at > 4);
  }
  check(
    range.trim() && !/[:/\\#]/.test(range) && validRange(range),
    "only registry semver ranges and npm aliases are supported",
  );
  return { name, range };
}

function overrides(value: unknown, depth = 0) {
  check(depth < 12);
  for (const [selector, replacement] of Object.entries(fields(value))) {
    const at = selector.lastIndexOf("@");
    const name = at > 0 ? selector.slice(0, at) : selector;
    if (at > 0) registrySpec(name, selector.slice(at + 1));
    if (name !== ".") packageName(name);
    if (typeof replacement === "string") registrySpec(name === "." ? "self" : name, replacement);
    else overrides(replacement, depth + 1);
  }
}

function project(pkg: Fields, entry: unknown, packages: Fields, name: string) {
  const locked = fields(entry);
  check(
    pkg.name === name &&
      pkg.private === true &&
      typeof pkg.version === "string" &&
      valid(pkg.version) === pkg.version,
    "expected a private landing project or domutils workspace",
  );
  const metadata = ["name", "version", "engines", "workspaces", ...groups, "peerDependenciesMeta"];
  const allowed = [
    ...metadata,
    "private",
    "type",
    "scripts",
    "main",
    "overrides",
    "license",
    "description",
    "packageManager",
  ];
  check(
    Object.keys(pkg).every((k) => allowed.includes(k)) &&
      Object.keys(locked).every((k) => metadata.includes(k) || k === "license"),
    "unsupported project or workspace settings",
  );
  check(
    metadata.every((k) => isDeepStrictEqual(pkg[k], locked[k])),
    "manifest and lockfile disagree",
  );
  if (pkg.packageManager !== undefined) {
    check(
      typeof pkg.packageManager === "string" && /^npm@\d+\.\d+\.\d+$/.test(pkg.packageManager),
      "expected npm as package manager",
    );
  }
  if (pkg.overrides !== undefined) overrides(pkg.overrides);
  for (const group of groups) {
    if (pkg[group] === undefined) continue;
    for (const [key, value] of Object.entries(fields(pkg[group]))) {
      const spec = registrySpec(key, value);
      if (group === "peerDependencies") continue;
      const nested = `${workspace}/node_modules/${key}`;
      const installed = fields(
        name === "domutils" && Object.hasOwn(packages, nested)
          ? packages[nested]
          : packages[`node_modules/${key}`],
      );
      check(
        (installed.name ?? key) === spec.name &&
          typeof installed.version === "string" &&
          satisfies(installed.version, spec.range),
        "direct dependency missing or outside its declared range",
      );
    }
  }
}

// No alternate resolver metadata. npm may record workspace globs on
// published tarballs; those are not local workspace links.
const tarballFields = new Set([
  "name",
  "version",
  "resolved",
  "integrity",
  "license",
  "funding",
  "dev",
  "bin",
  "peerDependenciesMeta",
  "cpu",
  "optional",
  "os",
  "libc",
  "devOptional",
  "hasInstallScript",
  "workspaces",
  "deprecated",
  "engines",
  "peer",
  ...groups,
]);

function tarball(path: string, pkg: Fields, hasWorkspace: boolean) {
  const relative =
    hasWorkspace && path.startsWith(`${workspace}/`) ? path.slice(workspace.length + 1) : path;
  check(relative.startsWith("node_modules/"), "unexpected lockfile path");
  const chain = relative.slice("node_modules/".length).split("/node_modules/");
  for (const part of chain) packageName(part);
  const name = pkg.name === undefined ? chain.at(-1) : pkg.name;
  packageName(name);
  check(
    Object.keys(pkg).every((k) => tarballFields.has(k)),
    "unsupported lockfile package metadata",
  );
  const { version, integrity } = pkg;
  check(
    typeof version === "string" && valid(version) === version,
    "unsupported link or package version",
  );
  const url = `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
  check(pkg.resolved === url, "expected a canonical HTTPS registry.npmjs.org tarball");
  check(
    typeof integrity === "string" && /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(integrity),
    "missing or invalid SHA-512 integrity",
  );
  for (const group of groups) {
    if (pkg[group] !== undefined)
      for (const [key, value] of Object.entries(fields(pkg[group]))) registrySpec(key, value);
  }
  if (pkg.bin !== undefined) {
    for (const [key, value] of Object.entries(fields(pkg.bin))) {
      check(
        /^[\w-][\w.-]*$/.test(key) &&
          typeof value === "string" &&
          /^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/.test(value) &&
          !value.split("/").includes(".."),
        "unsupported npm binary path",
      );
    }
  }
}

export function validateDependencies(root: Buffer, lockfile: Buffer, child?: Buffer) {
  const pkg = parse(root, "package.json");
  const lock = parse(lockfile, "package-lock.json");
  check(
    lock.lockfileVersion === 3 &&
      lock.name === pkg.name &&
      lock.version === pkg.version &&
      Object.keys(lock).every((k) =>
        ["name", "version", "requires", "packages", "lockfileVersion"].includes(k),
      ),
    "expected a matching npm v3 lockfile",
  );
  const packages = fields(lock.packages);
  check(
    isDeepStrictEqual(pkg.workspaces, child ? [workspace] : undefined),
    "only the domutils-compat workspace is supported",
  );
  project(pkg, packages[""], packages, "kipperacademy-landing");
  if (child) {
    const manifest = parse(child, `${workspace}/package.json`);
    check(
      manifest.workspaces === undefined &&
        isDeepStrictEqual(packages["node_modules/domutils"], { link: true, resolved: workspace }),
      "invalid domutils workspace link",
    );
    project(manifest, packages[workspace], packages, "domutils");
  }
  for (const [path, entry] of Object.entries(packages)) {
    if (!path || (child && (path === workspace || path === "node_modules/domutils"))) continue;
    tarball(path, fields(entry), Boolean(child));
  }
}
