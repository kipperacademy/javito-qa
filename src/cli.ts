import { randomUUID } from "node:crypto";
import { recordAttempt, startRun } from "./accounting.ts";
import { compose } from "./compose.ts";
import { loadConfig, SetupError } from "./config.ts";
import { connect } from "./db.ts";
import { migrate } from "./migrate.ts";

async function main(command: string | undefined) {
  if (command === "review") {
    const { prepareReview, reviewHelp } = await import("./review/command.ts");
    const args = process.argv.slice(3);
    if (args.length === 1 && args[0] === "--help") return console.log(reviewHelp);
    const review = prepareReview(args);
    const db = await connect(loadConfig(), "app");
    try {
      console.log(JSON.stringify(await review(db), null, 2));
    } finally {
      await db.end();
    }
    return;
  }
  if (command === "evaluate")
    return (await import("./evaluation/command.ts")).evaluate(process.argv.slice(3));
  if (
    !command ||
    ![
      "up",
      "down",
      "validate",
      "migrate",
      "check",
      "costs",
      "index",
      "search",
      "flows",
      "qa",
    ].includes(command)
  ) {
    throw new SetupError(
      "Expected up, down, validate, migrate, check, costs, index, search, flows, qa, evaluate or review. See README.md.",
    );
  }
  const operation =
    command === "qa"
      ? (await import("./qa/command.ts")).prepareQA(process.argv.slice(3))
      : command === "index" || command === "search" || command === "flows"
        ? (await import("./index/commands.ts")).prepare(command, process.argv.slice(3))
        : undefined;
  const config = loadConfig();
  if (command === "validate") {
    console.log("Configuration valid. Next: npm run db:up");
    return;
  }
  if (command === "up" || command === "down") return compose(command, config);
  const pr = process.argv[3];
  if (
    command === "costs" &&
    pr !== undefined &&
    pr !== "--local" &&
    (!/^[1-9]\d{0,9}$/.test(pr) || Number(pr) > 2147483647 || process.argv.length > 4)
  ) {
    throw new SetupError("Expected one positive PR number, e.g. npm run costs -- 123.");
  }
  if (command === "costs" && pr === "--local" && process.argv.length !== 4)
    throw new SetupError("Usage: npm run costs -- --local");
  const client = await connect(config, command === "migrate" ? "admin" : "app");
  try {
    if (operation) {
      console.log(JSON.stringify(await operation(client), null, 2));
    } else if (command === "migrate") {
      const count = await migrate(client);
      console.log(`Applied ${count} migration(s). Next: npm run db:check`);
    } else if (command === "costs") {
      const { rows } = await client.query(
        pr === "--local"
          ? "SELECT * FROM telemetry.costs WHERE kind='local_review' ORDER BY head_sha"
          : pr
            ? "SELECT * FROM telemetry.costs WHERE pr=$1 ORDER BY head_sha"
            : "SELECT * FROM telemetry.costs ORDER BY kind,pr,head_sha",
        pr && pr !== "--local" ? [pr] : [],
      );
      console.log(
        rows.length
          ? JSON.stringify(rows, null, 2)
          : pr === "--local"
            ? "No local review attempts recorded yet."
            : pr
              ? "No attempts recorded for this PR. Run npm run costs for all attempts."
              : "No attempts recorded yet. See README.md for run accounting.",
      );
    } else {
      await client.query("BEGIN");
      try {
        await client.query("SELECT '[1,0]'::vector <-> '[0,1]'::vector");
        const runId = await startRun(client, { kind: "indexing" });
        await recordAttempt(client, {
          id: randomUUID(),
          runId,
          stage: "probe",
          outcome: "succeeded",
          elapsedMs: 0,
        });
        await client.query("SELECT * FROM telemetry.costs LIMIT 0");
      } finally {
        await client.query("ROLLBACK");
      }
      console.log(
        "Ready: local PostgreSQL, pgvector and accounting (probe rolled back). Next: npm run test:db",
      );
    }
  } finally {
    await client.end();
  }
}

main(process.argv[2]).catch((error: unknown) => {
  // Never print raw environment values, DB errors, SQL or stack traces.
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (error instanceof SetupError) console.error(error.message);
  else if (code === "3D000")
    console.error("Local database missing. Run npm run db:up, then npm run db:migrate.");
  else if (code === "28P01")
    console.error(
      "Authentication failed. Restore the original .env passwords for this volume and retry.",
    );
  else if (process.argv[2] === "migrate" && code === "55P03")
    console.error(
      "Migration lock unavailable. Stop concurrent local index jobs and retry npm run db:migrate.",
    );
  else if (process.argv[2] === "migrate" && code === "57014")
    console.error(
      "Migration timed out or was canceled. Check concurrent jobs and database load before retrying npm run db:migrate.",
    );
  else if (process.argv[2] === "migrate" && code === "42704")
    console.error(
      "Missing role or object. Run npm run db:up to repair initialization; inspect pending SQL in db/migrations/ before retrying.",
    );
  else if (process.argv[2] === "migrate" && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code))
    console.error(
      `Migration failed (SQLSTATE ${code}). Check pending SQL in db/migrations/ before retrying.`,
    );
  else if (code === "42501")
    console.error(
      "Database permission denied. Ask the local admin to run npm run db:migrate and verify role grants before retrying.",
    );
  else if (code === "42P01" || code === "3F000" || code === "42704")
    console.error("Database objects missing. Run npm run db:migrate and retry.");
  else
    console.error(
      "Local database operation failed. Check SENTINELA_PORT, npm run db:up and db/migrations/, then retry.",
    );
  process.exitCode ??= 1;
});
