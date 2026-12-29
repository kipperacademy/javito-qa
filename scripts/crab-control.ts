import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { devNull } from "node:os";
import { localEndpoint } from "../src/compose.ts";

const image = "node@sha256:7af03b14a13c8cdd38e45058fd957bf00a72bbe17feac43b1c15a689c029c732";

// Three frozen versions of a synthetic shipping.js. Only the human fix names the threshold.
const original = "function shipping(cents) { return cents > 5000 ? 0 : 500; }";
const human = `const FREE_SHIPPING_CENTS = 5000;
function shipping(cents) { return cents >= FREE_SHIPPING_CENTS ? 0 : 500; }`;
const candidate = "function shipping(cents) { return cents >= 5000 ? 0 : 500; }";
const review = ["Orders exactly at the free-shipping threshold are incorrectly charged shipping."];
const checks = [
  {
    id: "inclusive-threshold",
    kind: "behavioral",
    test: "shipping(4999) === 500 && shipping(5000) === 0 && shipping(5001) === 0",
  },
  {
    id: "named-threshold",
    kind: "structural",
    test: 'shipping.toString().includes("FREE_SHIPPING_CENTS")',
  },
];

const options = {
  encoding: "utf8",
  stdio: "pipe",
  timeout: 20_000,
  killSignal: "SIGKILL",
  maxBuffer: 16_384,
} as const;

function run(host: string, source: string) {
  const tests = checks.map(({ test }) => test).join(", ");
  const output = execFileSync(
    "docker",
    [
      "--host",
      host,
      // Do not inject proxies or credentials from the operator's Docker configuration.
      "--config",
      devNull,
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--read-only",
      "--user=1000:1000",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=32",
      "--memory=128m",
      "--memory-swap=128m",
      "--cpus=0.5",
      // Bound the container even if the client disconnects.
      "--entrypoint=/usr/bin/timeout",
      image,
      "-k",
      "1",
      "5",
      "/usr/local/bin/node",
      "-e",
      `${source}\nconsole.log(JSON.stringify([${tests}]));`,
    ],
    { ...options, env: { PATH: process.env.PATH } },
  );
  const result: unknown = JSON.parse(output);
  if (
    !Array.isArray(result) ||
    result.length !== checks.length ||
    !result.every((value) => typeof value === "boolean")
  ) {
    throw new Error("Invalid control output");
  }
  return result.map((value) => (value ? "pass" : "fail"));
}

function control() {
  const { PATH, HOME, DOCKER_CONTEXT, DOCKER_CONFIG, DOCKER_HOST } = process.env;
  const host = localEndpoint(
    DOCKER_HOST ||
      execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
        ...options,
        env: { PATH, HOME, DOCKER_CONTEXT, DOCKER_CONFIG },
      }).trim(),
  );
  const before = run(host, original);
  const reference = run(host, human);
  const revised = run(host, candidate);
  if (
    before.includes("pass") ||
    reference.includes("fail") ||
    revised[0] !== "pass" ||
    revised[1] !== "fail"
  ) {
    throw new Error("Unexpected control results");
  }
  const cases = [
    { id: "shipping-partial", review },
    { id: "shipping-empty", review: [] },
  ];
  return {
    suite: "crab",
    mode: "smoke",
    origin: "fixture",
    dataset: hash(
      "sha256",
      JSON.stringify({ original, human, checks, ids: cases.map((c) => c.id) }),
    ),
    engine: "supplied-fixes-v1",
    environment: image,
    reviewer: {
      version: "synthetic-v1",
      model: "none",
      prompt: "none",
      retrieval: "none",
      tools: "none",
      change: "shipping-boundary-v1",
    },
    cases: cases.map(({ id, review }) => ({
      id,
      revision: hash("sha1", original),
      review,
      checks: checks.map(({ id, kind }, i) => ({
        id,
        kind,
        original: before[i],
        human: reference[i],
        candidate: review.length ? revised[i] : null,
      })),
    })),
  };
}

if (process.argv.length !== 2) {
  console.error("Usage: node scripts/crab-control.ts");
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(control()));
  } catch {
    console.error(
      `c-CRAB control failed. Check the local Docker socket, limits and cached ${image}; expected original 0/2, human 2/2 and candidate 1/2. No results emitted.`,
    );
    process.exitCode = 1;
  }
}
