import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const template = readFileSync(".env.example", "utf8");
const env = template.replace(
  /^SENTINELA_(ADMIN|APP)_PASSWORD=$/gm,
  (line) => line + randomBytes(32).toString("hex"),
);
try {
  writeFileSync(".env", env, { flag: "wx", mode: 0o600 });
  console.log("Created .env.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Kept existing .env.");
}
