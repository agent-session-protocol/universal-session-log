import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = resolve(import.meta.dirname, "..");
const repositorySkill = resolve(packageRoot, "../../skills/sesdb");

// 1. Assert byte-identity between packaged and repository skill files.
for (const rel of ["SKILL.md", "agents/openai.yaml"]) {
  const packaged = readFileSync(resolve(packageRoot, "skill", rel));
  const repository = readFileSync(resolve(repositorySkill, rel));
  if (!packaged.equals(repository)) {
    throw new Error(`packaged SESDB skill drifted: ${rel}`);
  }
}

const skillText = readFileSync(resolve(packageRoot, "skill", "SKILL.md"), "utf8");

// 2. Assert no known hallucinated flags or fields remain anywhere in SKILL.md.
const bannedPatterns = [
  { pattern: /\B--nonce\b/, reason: "hallucinated --nonce flag (use --exclude-session)" },
  { pattern: /\btool\.isError\b/, reason: "invalid SessionQL tools field (use tool.status)" },
  { pattern: /\bfrom\s+lineage\b[^\n]*\btimestampMs\b/, reason: "invalid SessionQL lineage field (use edge.globalSeq)" },
];
for (const { pattern, reason } of bannedPatterns) {
  if (pattern.test(skillText)) {
    throw new Error(`SKILL.md contains banned hallucination (${reason})`);
  }
}

// 3. Extract fenced shell blocks and split into tokenized command invocations.
function extractShellCommands(markdown) {
  const commands = [];
  const fenceRe = /```(?:sh|bash|shell)\r?\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRe.exec(markdown)) !== null) {
    const rawBlock = match[1].replace(/\\\r?\n\s*/g, " ");
    for (const rawLine of rawBlock.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      commands.push(line);
    }
  }
  return commands;
}

function splitShellWords(line) {
  const words = [];
  let current = "";
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") { escaped = true; continue; }
      if (ch === '"') { quote = null; continue; }
      current += ch;
      continue;
    }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current.length > 0) { words.push(current); current = ""; }
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error(`unterminated quote in SKILL.md command: ${line}`);
  if (current.length > 0) words.push(current);
  return words;
}

const shellLines = extractShellCommands(skillText);
if (shellLines.length === 0) {
  throw new Error("SKILL.md must contain executable fenced shell recipes");
}

const sesdbInvocations = [];
const sessionqlQueries = [];

for (const line of shellLines) {
  const tokens = splitShellWords(line);
  if (tokens[0] === "sesdb") {
    sesdbInvocations.push({ line, argv: tokens.slice(1) });
    if (tokens[1] === "query" && tokens[2]) {
      sessionqlQueries.push({ line, query: tokens[2] });
    }
  } else if (/^from\s+[A-Za-z_][A-Za-z0-9_]*\s*\|/i.test(line)) {
    sessionqlQueries.push({ line, query: line });
  }
}

if (sesdbInvocations.length === 0) {
  throw new Error("SKILL.md must contain at least one `sesdb` command in fenced shell blocks");
}

// 4. Validate every `sesdb <cmd>` against the REAL CLI registry (`cli-registry.ts`)
//    and every SessionQL query against the REAL parser/field registry (`query.ts`).
const registryPath = resolve(packageRoot, "src/cli-registry.ts");
const queryPath = resolve(packageRoot, "src/query.ts");
const distRegistryPath = resolve(packageRoot, "dist/cli-registry.js");
const distQueryPath = resolve(packageRoot, "dist/query.js");

const validatorCode = `
import { parseCliArgv } from ${JSON.stringify(pathToFileURL(registryPath).href)};
import { parseSessionQL } from ${JSON.stringify(pathToFileURL(queryPath).href)};

const payload = JSON.parse(process.env.SESDB_VERIFY_SKILL_PAYLOAD);
for (const item of payload.sesdbInvocations) {
  try {
    const parsed = parseCliArgv(item.argv);
    if (parsed.kind !== "command" && parsed.kind !== "help" && parsed.kind !== "version") {
      throw new Error("unexpected parsed kind");
    }
  } catch (err) {
    throw new Error("Invalid SKILL.md CLI recipe: " + item.line + " -> " + (err?.message ?? err));
  }
}
for (const item of payload.sessionqlQueries) {
  try {
    parseSessionQL(item.query);
  } catch (err) {
    throw new Error("Invalid SKILL.md SessionQL query: " + item.query + " -> " + (err?.message ?? err));
  }
}
`;

const tsxExists = existsSync(resolve(packageRoot, "node_modules/tsx"));
if (tsxExists) {
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", validatorCode], {
    cwd: packageRoot,
    env: {
      ...process.env,
      SESDB_VERIFY_SKILL_PAYLOAD: JSON.stringify({ sesdbInvocations, sessionqlQueries }),
    },
    stdio: "inherit",
  });
} else if (existsSync(distRegistryPath) && existsSync(distQueryPath)) {
  const { parseCliArgv } = await import(pathToFileURL(distRegistryPath).href);
  const { parseSessionQL } = await import(pathToFileURL(distQueryPath).href);
  for (const item of sesdbInvocations) {
    parseCliArgv(item.argv);
  }
  for (const item of sessionqlQueries) {
    parseSessionQL(item.query);
  }
} else {
  throw new Error("Neither tsx nor built dist/ found to verify SKILL.md against cli-registry and query.ts");
}

console.log(
  `Verified SESDB skill: byte-identical, ${sesdbInvocations.length} CLI recipes checked against CLI_REGISTRY, ` +
    `${sessionqlQueries.length} SessionQL queries checked against query.ts.`,
);
