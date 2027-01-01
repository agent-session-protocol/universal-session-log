import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const json = path => JSON.parse(readFileSync(join(repo, path), "utf8"));
const cargoVersion = path => {
  const match = readFileSync(join(repo, path), "utf8").match(/^version\s*=\s*"([^"]+)"/m);
  return match?.[1];
};

const sesdb = json("packages/sesdb/package.json");
const sesdbLock = json("packages/sesdb/package-lock.json");
const converter = json("packages/usl-convert/package.json");
const converterLock = json("packages/usl-convert/package-lock.json");
const engineVersion = cargoVersion("crates/sesdb-engine/Cargo.toml");
const queryVersion = cargoVersion("crates/usl-query/Cargo.toml");

if (sesdb.version !== sesdbLock.version || sesdb.version !== sesdbLock.packages?.[""]?.version) errors.push("SESDB package and lockfile versions differ");
if (converter.version !== converterLock.version || converter.version !== converterLock.packages?.[""]?.version) errors.push("converter package and lockfile versions differ");
if (engineVersion !== sesdb.version) errors.push("sesdb-engine and SESDB package versions differ");
if (queryVersion !== sesdb.version) errors.push("usl-query and SESDB package versions differ");

const notesPath = join(repo, ".github", "release-notes", `v${sesdb.version}.md`);
try {
  if (!statSync(notesPath).isFile()) errors.push("release notes are not a file");
  const notes = readFileSync(notesPath, "utf8");
  if (!notes.includes(`v${sesdb.version}`)) errors.push("release notes do not name the SESDB version");
  if (!notes.includes("## Current boundaries")) errors.push("release notes do not declare current boundaries");
} catch {
  errors.push(`missing release notes for v${sesdb.version}`);
}

const releaseTag = process.env.RELEASE_TAG
  ?? (process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
if (releaseTag && releaseTag !== `v${sesdb.version}`) errors.push(`release tag ${releaseTag} does not match v${sesdb.version}`);

if (errors.length) {
  console.error("Release verification failed:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`Release metadata is consistent: SESDB v${sesdb.version}; converter v${converter.version}`);
