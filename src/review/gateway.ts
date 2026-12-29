import { createGateway } from "@ai-sdk/gateway";
import { generateText } from "ai";
import { z } from "zod";
import type { Attempt } from "../accounting.ts";

export type Request = {
  key: string;
  model: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
};
export type Answer = {
  text?: string;
  usage: NonNullable<Attempt["usage"]>;
  failure?: "access" | "timeout" | "rate-limit" | "transport" | "response";
};

const path = "/v4/ai/language-model";
const allowedHeaders = [
  "authorization",
  "content-type",
  "ai-gateway-auth-method",
  "ai-gateway-protocol-version",
  "ai-language-model-id",
  "ai-language-model-specification-version",
  "ai-language-model-streaming",
];

const count = z.int().nonnegative().optional().catch(undefined);
const part = z.object({ type: z.enum(["text", "reasoning"]), text: z.string() });
const envelope = z.object({
  content: z.unknown().optional(),
  error: z.unknown().optional(),
  usage: z
    .object({
      inputTokens: z.object({ noCache: count, cacheRead: count }).optional().catch(undefined),
      outputTokens: z.object({ total: count }).optional().catch(undefined),
    })
    .nullish(),
});

function httpFailure({ ok, status }: Response): Answer["failure"] {
  if (ok) return undefined;
  if (status === 401 || status === 403) return "access";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate-limit";
  return status < 400 || status >= 500 ? "transport" : "response";
}

async function boundedBytes(response: Response) {
  if (!response.body) return;
  const bytes = new Uint8Array(1024 * 1024);
  let size = 0;
  // Count actual decoded bytes; exiting the loop early cancels the stream.
  for await (const chunk of response.body) {
    if (size + chunk.byteLength > bytes.byteLength) return;
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return bytes.subarray(0, size);
}

export async function gateway(req: Request): Promise<Answer> {
  const usage: Answer["usage"] = { model: req.model };
  if (!req.key.trim()) return { usage, failure: "access" };
  if (req.signal.aborted) return { usage, failure: "timeout" };
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
  let failure: Answer["failure"] = "transport";
  try {
    let sent = false;
    const provider = createGateway({
      apiKey: req.key,
      // A relative SDK base avoids the default origin's automatic runtime OIDC lookup.
      baseURL: "/v4/ai",
      fetch: async (url, init) => {
        if (
          sent ||
          url !== path ||
          init?.method !== "POST" ||
          typeof init.body !== "string" ||
          signal.aborted
        )
          throw Error();
        sent = true;
        const source = new Headers(init.headers);
        const headers = new Headers();
        for (const name of allowedHeaders) {
          const value = source.get(name);
          if (value === null) throw Error();
          headers.set(name, value);
        }
        const response = await fetch(`https://ai-gateway.vercel.sh${path}`, {
          method: "POST",
          headers,
          body: init.body,
          redirect: "error",
          signal,
        });
        const httpError = httpFailure(response);
        failure = httpError ?? "transport";
        const bytes = await boundedBytes(response);
        failure = httpError ?? "response";
        if (!bytes) throw Error();
        // Capture reported counters even when the SDK rejects the HTTP status or content.
        const body = envelope.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
        const input = body.usage?.inputTokens;
        const output = body.usage?.outputTokens?.total;
        if (input?.noCache !== undefined) usage.uncachedInput = input.noCache;
        if (input?.cacheRead !== undefined) usage.cachedInput = input.cacheRead;
        if (output !== undefined) usage.output = output;
        if (httpError || body.error != null) throw Error();
        // The SDK can drop unknown parts while keeping an apparently valid text answer.
        if (!Array.isArray(body.content) || !body.content.every((p) => part.safeParse(p).success))
          throw Error();
        return new Response(bytes, { status: response.status, headers: response.headers });
      },
    });
    const result = await generateText({
      model: provider(req.model),
      instructions: req.system,
      prompt: req.prompt,
      toolChoice: "none",
      maxOutputTokens: 16_384,
      maxRetries: 0,
      abortSignal: signal,
      telemetry: { isEnabled: false },
      onWarning: () => {},
    });
    if (
      !signal.aborted &&
      result.finishReason === "stop" &&
      result.content.every(
        (part) =>
          part.type === "reasoning" || (part.type === "text" && typeof part.text === "string"),
      ) &&
      result.text.length > 0
    )
      return { text: result.text, usage };
  } catch {
    // Never expose prompts, credentials, or provider errors to the caller.
  }
  return { usage, failure: signal.aborted ? "timeout" : failure };
}
