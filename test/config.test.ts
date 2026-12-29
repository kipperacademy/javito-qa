import assert from "node:assert/strict";
import { test } from "node:test";
import { localEndpoint } from "../src/compose.ts";
import { parseConfig } from "../src/config.ts";
import { migrations } from "../src/migrate.ts";

const env = { SENTINELA_APP_PASSWORD: "a".repeat(64), SENTINELA_ADMIN_PASSWORD: "b".repeat(64) };

test("defaults to the Compose port without provider credentials", () => {
  assert.deepEqual(parseConfig({ ...env, AI_GATEWAY_API_KEY: "ignored" }), {
    ...env,
    SENTINELA_PORT: 55432,
  });
});
test("rejects invalid ports and identical passwords", () => {
  for (const port of ["", "1023", "65536", "055432", "1234.0"]) {
    assert.throws(() => parseConfig({ ...env, SENTINELA_PORT: port }), /SENTINELA_PORT/);
  }
  assert.throws(
    () => parseConfig({ ...env, SENTINELA_APP_PASSWORD: env.SENTINELA_ADMIN_PASSWORD }),
    /must differ/,
  );
});
test("only local Docker sockets are accepted", () => {
  assert.equal(localEndpoint("unix:///var/run/docker.sock"), "unix:///var/run/docker.sock");
  for (const host of ["tcp://localhost:2375", "ssh://invalid.example", ""]) {
    assert.throws(() => localEndpoint(host), /Local Docker socket required/);
  }
});

test("ordered migration files have distinct checksums", () => {
  const files = migrations();
  assert.ok(files.length >= 2);
  assert.equal(new Set(files.map((file) => file.checksum)).size, files.length);
});
