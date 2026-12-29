import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";

const password = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.object({
  SENTINELA_PORT: z
    .string()
    .regex(/^[1-9]\d{0,4}$/)
    .default("55432")
    .transform(Number)
    .pipe(z.number().int().min(1024).max(65535)),
  SENTINELA_ADMIN_PASSWORD: password,
  SENTINELA_APP_PASSWORD: password,
});

export type Config = z.output<typeof schema>;

export class SetupError extends Error {}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const field = result.error.issues[0]?.path[0];
    const format =
      field === "SENTINELA_PORT"
        ? "an integer from 1024 to 65535"
        : "64 lowercase hexadecimal characters";
    throw new SetupError(
      `Check ${String(field)}: expected ${format}. Correct .env or shell overrides; restore original passwords for an existing volume. Run npm run setup only if .env is absent on a new install.`,
    );
  }
  if (result.data.SENTINELA_APP_PASSWORD === result.data.SENTINELA_ADMIN_PASSWORD) {
    throw new SetupError(
      "SENTINELA_APP_PASSWORD and SENTINELA_ADMIN_PASSWORD must differ. Restore the original .env.",
    );
  }
  return result.data;
}

export function loadConfig(): Config {
  let file: NodeJS.ProcessEnv = {};
  try {
    file = parseEnv(readFileSync(".env", "utf8"));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new SetupError("Cannot read .env. Check file permissions.");
    }
  }
  return parseConfig({ ...file, ...process.env });
}
