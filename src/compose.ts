import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { devNull } from "node:os";
import { type Config, SetupError } from "./config.ts";

export function localEndpoint(host: string) {
  if (!host.startsWith("unix:///") && host !== "npipe:////./pipe/docker_engine") {
    throw new SetupError(
      "Local Docker socket required. Select a local Docker context and unset remote DOCKER_HOST.",
    );
  }
  return host;
}

export function compose(command: "up" | "down", config: Config) {
  try {
    // Resolve once, pin the socket, and do not load Docker or Compose overrides from .env.
    const host = localEndpoint(
      process.env.DOCKER_HOST ||
        execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim(),
    );
    const env = { ...process.env, ...config, SENTINELA_PORT: String(config.SENTINELA_PORT) };
    for (const key of Object.keys(env)) {
      if (
        (key.startsWith("COMPOSE_") && key !== "COMPOSE_PROJECT_NAME") ||
        key === "DOCKER_CONTEXT" ||
        key === "DOCKER_HOST"
      )
        delete (env as NodeJS.ProcessEnv)[key];
    }
    const args = ["--host", host, "compose", "--env-file", devNull, "-f", "compose.yaml"];
    if (command === "down") {
      execFileSync("docker", [...args, "down"], { env, stdio: "inherit" });
      return;
    }
    execFileSync("docker", [...args, "up", "-d", "--wait", "--wait-timeout", "90"], {
      env,
      stdio: "inherit",
    });
    execFileSync(
      "docker",
      [
        ...args,
        "exec",
        "-T",
        "db",
        "sh",
        "-c",
        'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres',
      ],
      { env, input: readFileSync("db/init.sql"), stdio: ["pipe", "ignore", "pipe"] },
    );
    console.log("Database started. Next: npm run db:migrate");
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(
      "Local Docker operation failed. Check Docker, Compose, SENTINELA_PORT and the original .env passwords, then retry.",
    );
  }
}
