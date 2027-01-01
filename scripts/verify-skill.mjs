import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const target = resolve(import.meta.dirname, "../packages/sesdb/scripts/verify-skill.mjs");
execFileSync(process.execPath, [target], { stdio: "inherit" });
