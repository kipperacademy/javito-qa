// Gateway v4 wire response. Input is the total, including any reported cache reads.
export function reviewWire(
  text: string,
  {
    finishReason = "stop",
    input,
    cached,
    output,
  }: {
    finishReason?: string;
    input?: number;
    cached?: number;
    output?: number;
  } = {},
): Response {
  return Response.json({
    content: [{ type: "text", text }],
    finishReason: { unified: finishReason, raw: finishReason },
    usage: {
      inputTokens: {
        total: input,
        cacheRead: cached,
        noCache: input !== undefined && cached !== undefined ? input - cached : undefined,
      },
      outputTokens: { total: output },
    },
    warnings: [],
  });
}
