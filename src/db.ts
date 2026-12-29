import { Client } from "pg";
import type { Config } from "./config.ts";

export async function connect(config: Config, role: "admin" | "app"): Promise<Client> {
  const client = new Client({
    host: "127.0.0.1",
    port: config.SENTINELA_PORT,
    database: "sentinela",
    user: `sentinela_${role}`,
    password: role === "admin" ? config.SENTINELA_ADMIN_PASSWORD : config.SENTINELA_APP_PASSWORD,
    ssl: false,
    options: "-c search_path=public",
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    application_name: "javito-sentinela",
  });
  client.on("error", () => {
    console.error("Database connection lost. Check npm run db:up and retry.");
    process.exitCode = 1;
  });
  await client.connect();
  return client;
}

export async function transaction<T>(client: Client, action: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await action();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
