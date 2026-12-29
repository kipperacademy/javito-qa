// Read-time projections, including for older reviews. Never insert inferred charges as receipts.
// Reference prices and assumptions: README, “Local review costs”.
const rates = "gpt-5.2+gpt-6.3-astra+vercel-pro-iad1-2026-12-29";
const sandboxStages = new Set(["qa_snapshot", "qa_head", "qa_base"]);
type Count = number | string | null;
export type Meter = {
  id: string;
  stage: string;
  outcome?: string;
  model?: string | null;
  uncachedInput?: Count;
  cachedInput?: Count;
  output?: Count;
  cpuMs?: Count;
  memoryMbMs?: Count;
  sandboxMs?: Count;
  elapsed_ms?: Count;
  usd: string | null;
  pricing: string;
  pricingVersion?: string | null;
};

type Range = { min: number; max: number };
const fixed = (value: number): Range => ({ min: value, max: value });
function count(raw: Count | undefined) {
  const n = Number(raw);
  return raw != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function inference(row: Meter) {
  const input = count(row.uncachedInput),
    cached = count(row.cachedInput),
    output = count(row.output);
  if (input === null || cached === null || output === null) return null;
  if (row.model === "openai/gpt-5.2")
    return fixed((input * 1.75 + cached * 0.175 + output * 14) / 1_000_000);
  if (row.model === "openai/gpt-6.3-astra") {
    // The entire request takes the long-context rate, including output.
    const long = input + cached > 272_000;
    return fixed(
      (input * (long ? 16 : 8) + cached * (long ? 0.8 : 0.4) + output * (long ? 60 : 40)) /
        1_000_000,
    );
  }
  return null;
}

function sandbox(row: Meter): Range | null {
  const duration = count(row.sandboxMs),
    cpu = count(row.cpuMs),
    memory = count(row.memoryMbMs);
  // Successful snapshot responses sometimes omit all VM meters. Bound active CPU
  // by the configured four cores and wall time; do not invent a utilization rate.
  const elapsed = duration ?? (row.outcome === "succeeded" ? count(row.elapsed_ms) : null);
  if (!elapsed) return null;
  const gb = duration && memory ? memory / duration / 1024 : 8;
  const memoryHours = (gb * Math.ceil(elapsed / 60_000)) / 60;
  const base = 0.6 / 1_000_000 + memoryHours * 0.0212;
  const price = (ms: number) => base + (0.128 * ms) / 3_600_000;
  return cpu === null ? { min: price(0), max: price(4 * elapsed) } : fixed(price(cpu));
}

function price(row: Meter) {
  if (row.usd != null && (row.pricing === "receipt" || row.pricing === "estimate")) {
    const usd = Number(row.usd);
    return Number.isFinite(usd) && usd >= 0 ? fixed(usd) : null;
  }
  return sandboxStages.has(row.stage) ? sandbox(row) : inference(row);
}

// Round once for presentation, not per attempt. The ledger retains the original decimal strings.
function subtotal(rows: Meter[]) {
  let min = 0,
    max = 0;
  for (const row of rows) {
    const cost = price(row);
    if (!cost) return null;
    min += cost.min;
    max += cost.max;
  }
  return { min: Number(min.toFixed(9)), max: Number(max.toFixed(9)) };
}

type Report = { status: string; attempts: Meter[]; reused?: boolean };
type QA = { ledger?: Meter[]; attempts?: string[]; reused?: boolean; status?: string };
export function reviewUsage(reports: Report[], qa?: QA) {
  const unique = new Map<string, Meter>();
  for (const row of [...reports.flatMap((r) => r.attempts), ...(qa?.ledger ?? [])])
    unique.set(row.id.toLowerCase(), row);
  const rows = [...unique.values()];
  const missing =
    qa?.attempts?.some((id) => !unique.has(id.toLowerCase())) ||
    qa?.status === "pending-or-interrupted" ||
    reports.some(
      (r) =>
        r.status === "pending-or-interrupted" ||
        (!r.attempts.length && r.status !== "unreviewable"),
    );
  if (!rows.length && !missing) return;
  const models = rows.filter((r) => !sandboxStages.has(r.stage));
  const vms = rows.filter((r) => sandboxStages.has(r.stage));
  function sum(key: "cachedInput" | "uncachedInput" | "output") {
    let total = 0;
    for (const row of models) {
      const n = count(row[key]);
      if (n === null) return null;
      total += n;
    }
    return total;
  }
  const uncached = sum("uncachedInput"),
    cached = sum("cachedInput"),
    output = sum("output");
  const input = uncached === null || cached === null ? null : uncached + cached;
  const total = missing || input === null || output === null ? null : input + output;
  const usd = missing ? null : subtotal(rows);
  const pricing = !usd
    ? "unknown"
    : rows.every((row) => row.pricing === "receipt" && row.usd != null)
      ? "receipt"
      : "estimate";
  return {
    tokens: { total, input, cached, output },
    calls: models.length,
    sandboxes: vms.length,
    pricing,
    usd,
    gatewayUsd: models.length ? (subtotal(models)?.min ?? null) : null,
    sandboxUsd: vms.length ? subtotal(vms) : null,
    referenceRates: rows.some((r) => r.usd == null) ? rates : undefined,
    includesReused: Boolean(qa?.reused || reports.some((r) => r.reused)),
  };
}

export function describeUsage(usage: NonNullable<ReturnType<typeof reviewUsage>>) {
  const n = (v: number | null) => (v === null ? "?" : v.toLocaleString("pt-BR"));
  const money = (v: number) =>
    v.toLocaleString("pt-BR", {
      minimumFractionDigits: 4,
      maximumFractionDigits: v > 0 && v < 0.0001 ? 9 : 4,
    });
  const range = (r: Range | null) =>
    !r
      ? "indisponível"
      : r.min === r.max
        ? `US$ ${money(r.min)}`
        : `US$ ${money(r.min)}–${money(r.max)}`;
  const { tokens: t, pricing, usd, gatewayUsd, sandboxUsd } = usage;
  const lines = [
    t.total === null
      ? "Tokens: contagem incompleta."
      : `Tokens: ${n(t.total)} · entrada: ${n(t.input)} (${n(t.cached)} em cache) · saída: ${n(t.output)}`,
  ];
  const label =
    pricing === "receipt"
      ? "Custo confirmado"
      : pricing === "estimate"
        ? "Custo estimado"
        : "Custo total";
  const parts = [];
  if (usage.calls && (usage.sandboxes || !usd))
    parts.push(`IA: ${gatewayUsd === null ? "indisponível" : range(fixed(gatewayUsd))}`);
  if (usage.sandboxes && (usage.calls || !usd)) parts.push(`Sandbox: ${range(sandboxUsd)}`);
  lines.push([`${label}: ${range(usd)}`, ...parts].join(" · "));
  if (sandboxUsd && sandboxUsd.min !== sandboxUsd.max)
    lines.push("Faixa estimada: a Vercel não informou toda a CPU ativa do Sandbox.");
  if (usage.includesReused)
    lines.push("Inclui consumo original reutilizado, sem nova cobrança por essa parte.");
  return lines;
}
