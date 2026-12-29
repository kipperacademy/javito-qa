import { createGateway } from "@ai-sdk/gateway";
import {
  generateText,
  JSONParseError,
  NoObjectGeneratedError,
  Output,
  TypeValidationError,
} from "ai";
import { z } from "zod";
import type { Attempt } from "../accounting.ts";
import { planSchema } from "../qa/goal.ts";
import {
  discoverySchema,
  goalDiscovery,
  goalSchema,
  localDiscoverySchema,
  type ProtocolFailure,
  planning,
  schemaFailure,
  verification,
  verificationSchema,
} from "./protocol.ts";

export type Request = {
  key: string;
  model: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
  local?: boolean;
};
export type Answer = {
  text?: string;
  usage: NonNullable<Attempt["usage"]>;
  estimate?: NonNullable<Attempt["estimate"]>;
  failure?:
    | "access"
    | "timeout"
    | "rate-limit"
    | "transport"
    | "gateway-http"
    | "gateway-error"
    | "gateway-envelope"
    | "gateway-size"
    | "gateway-content"
    | "sdk"
    | "finish-length"
    | "finish-filter"
    | "finish-tools"
    | "finish-error"
    | "finish-other"
    | ProtocolFailure;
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
// Persist only a bounded USD amount, never arbitrary routing or provider metadata.
const dollars = z
  .string()
  .regex(/^\d{1,10}(?:\.\d{1,18})?$/)
  .optional();
const metadata = z.object({
  gateway: z.object({ gatewayCost: dollars, cost: dollars, surchargeCost: dollars }),
});
const envelope = z.object({
  providerMetadata: metadata.optional().catch(undefined),
  content: z.unknown().optional(),
  error: z.unknown().optional(),
  finishReason: z.unknown().optional(),
  structuredOutputText: z.unknown().optional(),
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
  return status < 400 ? "transport" : "gateway-http";
}

// Check the wire finish before the SDK tries to parse a truncated object.
function finishFailure(reason: unknown): Answer["failure"] {
  const finish = z.object({ unified: z.string() }).safeParse(reason);
  if (!finish.success) return "gateway-envelope";
  switch (finish.data.unified) {
    case "stop":
      return undefined;
    case "length":
      return "finish-length";
    case "content-filter":
      return "finish-filter";
    case "tool-calls":
      return "finish-tools";
    case "error":
      return "finish-error";
    default:
      return "finish-other";
  }
}

async function boundedBytes(response: Response) {
  if (!response.body) return new Uint8Array();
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
  const answer: Answer = { usage };
  let failure: Answer["failure"] = "sdk";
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
        failure = "transport";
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
        if (!bytes) {
          failure = httpError ?? "gateway-size";
          throw Error();
        }
        failure = httpError ?? "gateway-envelope";
        // Capture reported counters even when the SDK rejects the HTTP status or content.
        const body = envelope.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
        const billing = body.providerMetadata?.gateway;
        // gatewayCost already includes surcharges. Never substitute marketCost.
        const usd =
          billing?.gatewayCost ??
          (billing?.surchargeCost === undefined ? billing?.cost : undefined);
        if (usd !== undefined) answer.estimate = { usd, pricingVersion: "gateway-metadata-v1" };
        const input = body.usage?.inputTokens;
        const output = body.usage?.outputTokens?.total;
        if (input?.noCache !== undefined) usage.uncachedInput = input.noCache;
        if (input?.cacheRead !== undefined) usage.cachedInput = input.cacheRead;
        if (output !== undefined) usage.output = output;
        failure =
          httpError ?? (body.error != null ? "gateway-error" : finishFailure(body.finishReason));
        if (failure) throw Error();
        failure = "gateway-content";
        // The SDK can drop unknown parts while keeping an apparently valid text answer.
        if (
          !Array.isArray(body.content) ||
          !body.content.every((p) => part.safeParse(p).success) ||
          (body.structuredOutputText !== undefined && typeof body.structuredOutputText !== "string")
        )
          throw Error();
        failure = "sdk";
        return new Response(bytes, { status: response.status, headers: response.headers });
      },
    });
    const result = await generateText({
      model: provider(req.model),
      instructions: req.system,
      prompt: req.prompt,
      output:
        req.system === planning
          ? Output.object({ name: "journey", schema: planSchema })
          : req.system === goalDiscovery
            ? Output.object({ name: "goal_review", schema: goalSchema })
            : req.system === verification
              ? Output.object({ name: "verification", schema: verificationSchema })
              : Output.object({
                  name: "discovery",
                  schema: req.local ? localDiscoverySchema : discoverySchema,
                }),
      providerOptions: { openai: { strictJsonSchema: true } },
      toolChoice: "none",
      maxOutputTokens: 16_384,
      maxRetries: 0,
      abortSignal: signal,
      telemetry: { isEnabled: false },
      onWarning: () => {},
    });
    if (!signal.aborted && result.finishReason === "stop") {
      if (!result.content.every((p) => part.safeParse(p).success))
        return { ...answer, failure: "gateway-content" };
      // The SDK can select structuredOutputText even when no plain text part exists.
      // Return only its schema-checked object, never reasoning or drafts.
      return { ...answer, text: JSON.stringify(result.output) };
    }
  } catch (error) {
    // Never expose prompts, credentials, or provider errors to the caller.
    if (NoObjectGeneratedError.isInstance(error)) {
      if (!error.text?.trim()) failure = "empty";
      else if (JSONParseError.isInstance(error.cause)) failure = "json";
      else if (TypeValidationError.isInstance(error.cause))
        failure = schemaFailure(error.cause.cause);
    }
  }
  return { ...answer, failure: signal.aborted ? "timeout" : failure };
}
