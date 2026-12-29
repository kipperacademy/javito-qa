import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sensitiveProse } from "../index/privacy.ts";
import { type Device, screenshot } from "./evidence.ts";

export const planSchema = z
  .strictObject({
    route: z.enum([
      "/",
      "/empresas",
      "/cursos-de-programacao",
      "/materiais-gratuitos",
      "/skills",
      "/ai-engineer",
    ]),
    steps: z
      .array(
        z.strictObject({
          action: z.enum(["heading", "visible", "absent", "click"]),
          text: z
            .string()
            .trim()
            .min(1)
            .max(160, { abort: true })
            .refine(
              (text) =>
                !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|:\/\/|\[REDACTED\]/u.test(text) &&
                !sensitiveProse(text),
            ),
        }),
      )
      .max(6),
  })
  .refine(({ steps }) => !steps.length || steps.at(-1)?.action !== "click");
export type Plan = z.infer<typeof planSchema>;
export type Target = { plan: Plan; driver: Buffer };
export const planningSchema = z.strictObject({
  attempt: z.uuidv4(),
  plan: planSchema.nullable(),
});
export const goalResult = z.strictObject({
  status: z.enum(["pass", "fail", "inconclusive"]),
  steps: z.array(z.enum(["pass", "fail"])).max(6),
  captures: z.array(z.int().min(0).max(6)).max(7),
  video: z.boolean(),
});
export type GoalResult = z.infer<typeof goalResult>;
export function unavailable(): GoalResult {
  return { status: "inconclusive", steps: [], captures: [], video: false };
}

export function consistentGoal(result: GoalResult, plan: Plan) {
  const { status, steps, captures, video } = result;
  if (
    !plan.steps.length ||
    steps.length > plan.steps.length ||
    captures.length > steps.length + 1 ||
    captures.some((n, i) => n !== i)
  )
    return false;
  const stop = steps.findIndex((s, i) => s === "fail" && plan.steps[i]?.action === "click");
  if (stop >= 0 && stop !== steps.length - 1) return false;
  if (status === "inconclusive") return true;
  return (
    video &&
    captures.length === steps.length + 1 &&
    (steps.length === plan.steps.length || stop >= 0) &&
    (status === "fail") === steps.includes("fail")
  );
}

// Files come from an untrusted VM. Bound transfers and never launch a host decoder/player.
async function saveVideo(stream: NodeJS.ReadableStream | null, path: string) {
  if (!stream) throw Error();
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > 32 * 1024 * 1024) throw Error();
    buffers.push(data);
  }
  const data = Buffer.concat(buffers);
  if (
    data.length < 256 ||
    data.readUInt32BE(0) !== 0x1a45dfa3 ||
    !data.subarray(0, 128).includes("webm") ||
    !data.includes(Buffer.from("1f43b675", "hex"))
  )
    throw Error();
  await writeFile(path, data, { mode: 0o600, flag: "wx" });
}

export async function collectGoal(
  plan: Plan,
  json: string,
  device: Device,
  dir: string,
  read: (name: string) => Promise<NodeJS.ReadableStream | null>,
) {
  const result = goalResult.parse(JSON.parse(json));
  if (!consistentGoal(result, plan)) throw Error();
  const saved = unavailable();
  saved.steps = result.steps;
  if (result.video) {
    try {
      await saveVideo(await read("goal.webm"), join(dir, `${device}-goal.webm`));
      saved.video = true;
    } catch {
      /* Keep screenshots even when the video is unavailable. */
    }
  }
  for (const i of result.captures) {
    const name = `goal-${i}.png`;
    try {
      await screenshot(await read(name), device, dir, `${device}-${name}`);
      saved.captures.push(i);
    } catch {
      break;
    }
  }
  if (saved.video && saved.captures.length === result.captures.length) saved.status = result.status;
  return saved;
}
