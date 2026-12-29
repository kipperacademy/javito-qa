import assert from "node:assert/strict";
import { test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { prepareQA } from "../src/qa/command.ts";
import { transport } from "../src/qa/transport.ts";

test("live QA requires pinned transfer inputs before reading credentials", () => {
  assert.throws(
    () => prepareQA(["origin/main", "a".repeat(40), "--live", "1"]),
    /pinned TARGET_SHA/,
  );
});

// Exercise the installed SDK below its retry and OIDC layers, with no network.
test("sandbox SDK sends only one pinned create POST, with only the supplied identity", async (t) => {
  const override = process.env.VERCEL_SANDBOX_API_URL;
  process.env.VERCEL_SANDBOX_API_URL = "http://example.invalid";
  t.after(() => {
    if (override === undefined) delete process.env.VERCEL_SANDBOX_API_URL;
    else process.env.VERCEL_SANDBOX_API_URL = override;
  });
  const claims = Buffer.from(
    JSON.stringify({ owner_id: "other", project_id: "other", exp: 1 }),
  ).toString("base64url");
  const token = `fake.${claims}.fixture`;
  const options = transport({ teamId: "expected", projectId: "project", token });
  assert.equal(options.baseUrl, "https://api.vercel.com");
  const posts: {
    url: string;
    auth: string | null;
    redirect?: string | undefined;
    method?: string | undefined;
  }[] = [];
  let status = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    posts.push({
      url: input,
      auth: new Headers(init.headers).get("authorization"),
      redirect: init.redirect,
      method: init.method,
    });
    if (!status) throw Error("response lost");
    return new Response("", { status });
  });
  for (status of [0, 429, 503, 401]) {
    posts.length = 0;
    await assert.rejects(Sandbox.create({ ...options, name: "jv-test", persistent: false }), {
      name: "AbortError",
    });
    assert.deepEqual(posts, [
      {
        url: "https://api.vercel.com/v3/sandboxes?teamId=expected",
        auth: `Bearer ${token}`,
        redirect: "error",
        method: "POST",
      },
    ]);
  }
  await assert.rejects(options.fetch("http://example.invalid"), { name: "AbortError" });
  assert.equal(posts.length, 1);
});
