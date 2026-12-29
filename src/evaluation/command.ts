import { loadConfig, SetupError } from "../config.ts";
import { connect, transaction } from "../db.ts";
import { inspectInTransaction, recordInTransaction, summary } from "./history.ts";
import { readInput } from "./input.ts";
import { score } from "./score.ts";

export async function evaluate(args: string[]) {
  const [command, arg] = args;
  if (
    args.length !== 2 ||
    !arg ||
    !command ||
    !["score", "record", "show", "accept"].includes(command)
  ) {
    throw new SetupError(
      "Expected npm run evaluate -- score FILE | record FILE | show RUN_UUID | accept RUN_UUID. See docs/evaluation.md.",
    );
  }
  const input = command === "score" || command === "record" ? readInput(arg) : null;
  if (!input && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(arg)) {
    throw new SetupError(
      "Invalid RUN_UUID. Use the lowercase UUID printed by npm run evaluate -- record FILE.",
    );
  }
  const result = await (async () => {
    if (input && command === "score") {
      const result = score(input);
      return {
        next:
          summary(result) ??
          "No writes. Run npm run evaluate -- record FILE to compare against accepted history.",
        ...result,
      };
    }
    const db = await connect(loadConfig(), command === "accept" ? "admin" : "app");
    try {
      return await transaction(db, () =>
        input
          ? recordInTransaction(db, input)
          : inspectInTransaction(db, arg, command === "accept"),
      );
    } finally {
      await db.end();
    }
  })();
  const { suite, metric, score: value, complete, cases, ...rest } = result;
  console.log(JSON.stringify({ suite, metric, complete, score: value, ...rest, cases }, null, 2));
  if (!complete) process.exitCode = 2;
}
