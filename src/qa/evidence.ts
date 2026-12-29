import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { z } from "zod";

export const viewports = { desktop: [1440, 900], mobile: [390, 844] } as const;
export type Device = keyof typeof viewports;
const order = [
  "home",
  "pricing",
  "undecided",
  "refused",
  "accepted",
  "collector-failure",
  "revoked",
] as const;
const count = z.int().nonnegative().max(100000);
const step = z.enum(order);
const images = order.map((name) => (name === "pricing" ? "price" : name));
const activationOrder = [
  "undecided",
  "refused",
  "accepted",
  "accepted",
  "collector-failure",
  "revoked",
] as const;
const failure = z.enum([
  "tracking-without-consent",
  "blocked-request",
  "collector",
  "checkout",
  "original-page",
  "unexpected-attribution",
  "click-id",
  "click-time",
  "duplicate-click-id",
  "original-target",
  "fixture-offer",
  "fixture-price",
  "hero",
  "consent",
  "interaction",
]);
const schema = z.strictObject({
  status: z.enum(["pass", "fail", "inconclusive"]),
  steps: z.array(step).max(order.length),
  stoppedAt: step.nullable(),
  startup: z
    .enum([
      "arguments",
      "playwright",
      "connect",
      "context",
      "intercept",
      "emulation",
      "navigate",
      "inspect",
      "screenshot",
    ])
    .optional(),
  invariant: z.union([failure, z.enum(["infrastructure", "interception"])]).nullable(),
  interaction: z
    .enum([
      "hero-link",
      "mobile-menu",
      "intro-link",
      "offer-link",
      "hero-reachability",
      "hero-navigation",
      "pricing-section",
      "faq",
      "intro-price",
      "offer-price",
      "faq-price",
      "intro-reachability",
      "offer-reachability",
      "intro-activation",
      "offer-activation",
      "intro-popup",
      "offer-popup",
      "decline-consent",
      "open-consent",
      "accept-consent",
      "revoke-consent",
    ])
    .optional(),
  failureCapture: z.literal("failure").optional(),
  captures: z.array(z.enum(images)).max(images.length),
  original: z
    .strictObject({ target: z.enum(["academy-checkout", "other"]), fixtureOffer: z.boolean() })
    .nullable(),
  activations: z
    .array(
      z.strictObject({
        step: z.enum(activationOrder),
        input: z.enum(["pointer", "keyboard"]),
        destinationMatched: z.boolean(),
        attribution: z.enum(["absent", "valid", "invalid", "reused"]),
      }),
    )
    .max(activationOrder.length),
  network: z.strictObject({
    blocked: count,
    collector: count,
    failedCollector: count,
    checkout: count,
  }),
  consoleErrors: count,
});
// Older drivers reported only the invariant. A new operation must be reachable
// at the recorded point in the journey, independently of any failure image.
function consistentInteraction(report: z.infer<typeof schema>) {
  const { interaction, invariant, stoppedAt, captures, original, activations, network } = report;
  if (interaction === undefined) return true;
  if (invariant !== "interaction" || stoppedAt === null) return false;
  const link = interaction === "intro-link" || interaction === "offer-link";
  if (stoppedAt === "home") {
    if (captures.length) return false;
    if (interaction === "hero-link" || interaction === "mobile-menu") return original === null;
    return link && (!original || (original.target === "academy-checkout" && original.fixtureOffer));
  }
  if (stoppedAt === "pricing") {
    return captures.length === 1
      ? ["hero-reachability", "hero-navigation", "pricing-section"].includes(interaction)
      : [
          "faq",
          "intro-price",
          "offer-price",
          "faq-price",
          "intro-reachability",
          "offer-reachability",
        ].includes(interaction);
  }
  const last = activations.at(-1);
  const started = last?.step === stoppedAt;
  switch (interaction) {
    case "decline-consent":
      return !started && stoppedAt === "refused";
    case "open-consent":
      return !started && (stoppedAt === "accepted" || stoppedAt === "revoked");
    case "accept-consent":
      return !started && stoppedAt === "accepted";
    case "revoke-consent":
      return !started && stoppedAt === "revoked";
  }
  // Both original links are rechecked before each click and again after a
  // matching popup. Reachability, activation and popup waits precede its record.
  if (link) return !started || last.destinationMatched;
  if (activationOrder[activations.length] !== stoppedAt) return false;
  if (started && (!last.destinationMatched || last.attribution !== "valid" || !network.collector))
    return false;
  const placement = activations.length % 2 === 0 ? "intro" : "offer";
  return [`${placement}-reachability`, `${placement}-activation`, `${placement}-popup`].includes(
    interaction,
  );
}

export function evidence(json: string) {
  const report = schema.parse(JSON.parse(json));
  const next = order[report.steps.length] ?? null;
  const { checkout, collector, failedCollector } = report.network;
  const { invariant, status, captures, steps, original, activations } = report;
  // A stopped step may already have written its screenshot or observed a failing popup.
  const required = activationOrder.filter((name) => steps.includes(name)).length;
  for (const [i, observation] of activations.entries()) {
    const { step, input, destinationMatched, attribution } = observation;
    const attributed = step === "accepted" || step === "collector-failure";
    if (
      step !== activationOrder[i] ||
      input !== (i === 3 ? "keyboard" : "pointer") ||
      (i >= required && step !== next) ||
      (i < required && (!destinationMatched || attribution !== (attributed ? "valid" : "absent")))
    )
      throw Error("Invalid checkout evidence");
  }
  if (
    steps.some((name, i) => name !== order[i]) ||
    captures.some((name, i) => name !== images[i] || i > steps.length) ||
    // Legacy drivers stopped taking checkpoint screenshots after home and price.
    (captures.length > 2
      ? captures.length !== steps.length
      : captures.length < Math.min(steps.length, 2)) ||
    (steps.length > 0 && (original?.target !== "academy-checkout" || !original.fixtureOffer)) ||
    activations.length < required ||
    (status === "pass") !== (invariant === null) ||
    (status === "fail") !== failure.safeParse(invariant).success ||
    report.stoppedAt !== next ||
    (report.startup !== undefined && (next !== "home" || invariant !== "infrastructure")) ||
    (report.failureCapture !== undefined && status !== "fail") ||
    !consistentInteraction(report) ||
    (report.status === "pass") !== (next === null) ||
    failedCollector > collector ||
    (report.status === "pass" &&
      (checkout !== 6 || collector < 3 || failedCollector !== 1 || report.network.blocked !== 0))
  )
    throw Error("Incomplete QA evidence");
  return report;
}

// Only accept bounded viewport screenshots. Drop text, time and other ancillary chunks.
// Pixels are still untrusted; keep private and review manually before any sharing.
export async function screenshot(
  stream: NodeJS.ReadableStream | null,
  device: Device,
  dir: string,
  name: string,
) {
  if (!stream) throw Error("Missing capture");
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 6 * 1024 * 1024) throw Error("Oversize capture");
    buffers.push(bytes);
  }
  const data = Buffer.concat(buffers);
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const out = [signature];
  if (!data.subarray(0, 8).equals(signature)) throw Error("Not PNG");
  const [width, height] = viewports[device];
  for (let p = 8; p + 12 <= data.length && out.length < 1024; ) {
    const length = data.readUInt32BE(p);
    const end = p + length + 12;
    const tag = data.toString("latin1", p + 4, p + 8);
    if (end > data.length || crc32(data.subarray(p + 4, end - 4)) !== data.readUInt32BE(end - 4))
      break;
    if (p === 8) {
      if (
        tag !== "IHDR" ||
        length !== 13 ||
        data.readUInt32BE(16) !== width ||
        data.readUInt32BE(20) !== height ||
        data[24] !== 8 ||
        ![2, 6].includes(data[25] ?? 0) ||
        data[26] !== 0 ||
        data[27] !== 0 ||
        data[28] !== 0
      )
        break;
    } else if (tag === "IEND") {
      if (end !== data.length || length || out.length < 3) break;
      // A valid CRC doesn't mean Chromium produced a decodable screenshot.
      // Our non-interlaced RGB(A) contract fixes every scanline's exact size.
      const stride = 1 + width * (data[25] === 2 ? 3 : 4);
      const pixels = inflateSync(
        Buffer.concat(out.slice(2).map((chunk) => chunk.subarray(8, -4))),
        {
          maxOutputLength: stride * height,
          rejectGarbageAfterEnd: true,
        },
      );
      if (pixels.length !== stride * height) break;
      for (let row = 0; row < pixels.length; row += stride) {
        if ((pixels[row] ?? 5) > 4) throw Error("Invalid scanline");
      }
      out.push(data.subarray(p, end));
      await writeFile(join(dir, name), Buffer.concat(out), { mode: 0o600, flag: "wx" });
      return name;
    } else if (tag !== "IDAT") {
      if (!/^[a-z][A-Za-z]{3}$/.test(tag)) break;
      p = end;
      continue;
    }
    out.push(data.subarray(p, end));
    p = end;
  }
  throw Error("Invalid capture");
}
