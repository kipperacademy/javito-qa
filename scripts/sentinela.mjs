#!/usr/bin/env node
import { resolve } from "node:path";

// Anchor .env, tool scripts and configuration in this installation. Only a
// user-supplied evidence path is resolved against the invocation directory.
const cwd = process.cwd();
process.chdir(resolve(import.meta.dirname, ".."));
const { local } = await import("../src/review/local.ts");
await local(process.argv.slice(2), cwd);
