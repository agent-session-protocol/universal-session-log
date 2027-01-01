/**
 * Unified 18-harness built-in resume target registry & resume command builder.
 *
 * Strictly covers the 18 built-in USL harnesses (zero external community harnesses).
 * Pure TypeScript — strictly zero `node:*` imports.
 */

import type { BuiltinHarnessId, HarnessResumeCommand, HarnessResumeTargetSpec } from "./types.js";

export const HARNESS_RESUME_TARGETS: readonly HarnessResumeTargetSpec[] = Object.freeze([
  {
    provider: "claude",
    displayName: "Claude Code",
    aliases: ["claude-code"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: false,
    supportsInactiveBranches: false,
    supportsOpaqueContinuation: true,
    opaqueFields: ["thinking.signature"],
    defaultInstallRoot: "~/.claude/projects",
    defaultArtifactPattern: "<encoded-cwd>/<sessionId>.jsonl",
    resumeCommandTemplate: "claude --resume {nativeSessionId}",
    resumeArgvTemplate: ["claude", "--resume", "{nativeSessionId}"],
    notes: "JSONL conversation chain with thinking.signature, redacted_thinking, and agent-<id>.jsonl sidechain descriptors.",
  },
  {
    provider: "codex",
    displayName: "OpenAI Codex CLI",
    aliases: ["codex-cli"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: true,
    supportsInactiveBranches: false,
    supportsOpaqueContinuation: true,
    opaqueFields: ["encrypted_content"],
    defaultInstallRoot: "~/.codex/sessions",
    defaultArtifactPattern: "YYYY/MM/DD/rollout-<ts>-<sessionId>.jsonl",
    resumeCommandTemplate: "codex resume {nativeSessionId}",
    resumeArgvTemplate: ["codex", "resume", "{nativeSessionId}"],
    notes: "Rollout JSONL (or .jsonl.zst) preserving session_meta, turn_context, and encrypted_content reasoning items.",
  },
  {
    provider: "pi",
    displayName: "Pi Coding Agent",
    aliases: ["pi-agent"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: true,
    opaqueFields: ["thinking.signature"],
    defaultInstallRoot: "~/.pi/agent/sessions",
    defaultArtifactPattern: "--<encoded-cwd>--/<ts>_<sessionId>.jsonl",
    resumeCommandTemplate: "pi --session {primaryPath}",
    resumeArgvTemplate: ["pi", "--session", "{primaryPath}"],
    notes: "Version-3 session JSONL with parentId tree chain and thinkingSignature preservation.",
  },
  {
    provider: "kimi",
    displayName: "Kimi Code",
    aliases: ["kimi-code"],
    storageKind: "multi-artifact",
    supportsSqliteMode: false,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.kimi-code/sessions",
    defaultArtifactPattern: "wd_<name>_<hash>/<sessionId>/{state.json,agents/main/wire.jsonl}",
    resumeCommandTemplate: "kimi --session {nativeSessionId}",
    resumeArgvTemplate: ["kimi", "--session", "{nativeSessionId}"],
    notes: "Multi-artifact directory containing state.json and main/subagent wire.jsonl transcripts.",
  },
  {
    provider: "deepseek",
    displayName: "DeepSeek Harness (DSH)",
    aliases: ["dsh", "deepseek-harness"],
    storageKind: "zstd-jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: true,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.dsh/sessions",
    defaultArtifactPattern: "--<encoded-cwd>--/<sessionId>/session.v4.jsonl[.zstd]",
    resumeCommandTemplate: "dsh headless --session-id {nativeSessionId}",
    resumeArgvTemplate: ["dsh", "headless", "--session-id", "{nativeSessionId}"],
    notes: "Slash-namespaced DSH JSONL or concatenated multi-frame .jsonl.zstd archive.",
  },
  {
    provider: "dimagent",
    displayName: "Dimagent / Dimcode",
    aliases: ["dimcode"],
    storageKind: "sqlite",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.dimcode/v2",
    defaultArtifactPattern: "dimcode.sqlite",
    resumeCommandTemplate: "dimcode --resume {nativeSessionId}",
    resumeArgvTemplate: ["dimcode", "--resume", "{nativeSessionId}"],
    notes: "SQLite WAL database with sessions, session_states, and ordered messages tables.",
  },
  {
    provider: "opencode",
    displayName: "OpenCode",
    aliases: [],
    storageKind: "sqlite",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.local/share/opencode",
    defaultArtifactPattern: "opencode.db",
    resumeCommandTemplate: "opencode --session {nativeSessionId}",
    resumeArgvTemplate: ["opencode", "--session", "{nativeSessionId}"],
    notes: "OpenCode V2 SQLite schema (session, message, part) with lossless revert/inactive branch retention.",
  },
  {
    provider: "copilot",
    displayName: "GitHub Copilot",
    aliases: ["github-copilot", "copilot-chat"],
    storageKind: "hybrid",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.copilot",
    defaultArtifactPattern: "chatSessions/<sessionId>.json | session-store.db",
    resumeCommandTemplate: "copilot --resume {nativeSessionId}",
    resumeArgvTemplate: ["copilot", "--resume", "{nativeSessionId}"],
    notes: "Hybrid VS Code chatSessions JSON/JSONL or Chronicle session-store.db SQLite database.",
  },
  {
    provider: "devin",
    displayName: "Devin CLI",
    aliases: ["devin-cli"],
    storageKind: "sqlite",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.devin",
    defaultArtifactPattern: "sessions.db",
    resumeCommandTemplate: "devin --resume {nativeSessionId}",
    resumeArgvTemplate: ["devin", "--resume", "{nativeSessionId}"],
    notes: "SQLite sessions.db with sessions.head_id and parent_id tree retaining unreachable rewound branches.",
  },
  {
    provider: "hermes",
    displayName: "Hermes Agent",
    aliases: ["hermes-agent"],
    storageKind: "sqlite",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.hermes",
    defaultArtifactPattern: "state.db",
    resumeCommandTemplate: "hermes --resume {nativeSessionId}",
    resumeArgvTemplate: ["hermes", "--resume", "{nativeSessionId}"],
    notes: "SQLite state.db with sessions, messages (compacted/reverted flags), and compactions tables.",
  },
  {
    provider: "kiro",
    displayName: "Kiro / Kiro CLI",
    aliases: ["kiro-cli"],
    storageKind: "hybrid",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.kiro/sessions",
    defaultArtifactPattern: "<sessionId>.json | kiro-cli/data.sqlite3",
    resumeCommandTemplate: "kiro-cli chat --resume {nativeSessionId}",
    resumeArgvTemplate: ["kiro-cli", "chat", "--resume", "{nativeSessionId}"],
    notes: "Hybrid JSON conversation file or kiro-cli data.sqlite3 (conversations_v2 table).",
  },
  {
    provider: "zcode",
    displayName: "ZCode",
    aliases: [],
    storageKind: "sqlite",
    supportsSqliteMode: true,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.zcode",
    defaultArtifactPattern: "db.sqlite",
    resumeCommandTemplate: "zcode --resume {nativeSessionId}",
    resumeArgvTemplate: ["zcode", "--resume", "{nativeSessionId}"],
    notes: "SQLite db.sqlite with head_message_id and parent_id/rewound branch history.",
  },
  {
    provider: "minimax",
    displayName: "MiniMax Code",
    aliases: ["minimax-code"],
    storageKind: "multi-artifact",
    supportsSqliteMode: false,
    supportsZstdMode: true,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.minimax/sessions",
    defaultArtifactPattern: "<sessionId>/{session.jsonl,metadata.json,snapshots/s0.json.zst}",
    resumeCommandTemplate: "minimax --resume {nativeSessionId}",
    resumeArgvTemplate: ["minimax", "--resume", "{nativeSessionId}"],
    notes: "Multi-artifact session directory with session.jsonl, metadata.json, and Zstd-compressed snapshots/*.json.zst.",
  },
  {
    provider: "antigravity",
    displayName: "Antigravity IDE",
    aliases: ["agy", "antigravity-ide"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: true,
    opaqueFields: ["thinking.signature"],
    defaultInstallRoot: "~/.gemini/antigravity/brain",
    defaultArtifactPattern: "brain/<sessionId>/.system_generated/logs/transcript.jsonl",
    resumeCommandTemplate: "antigravity --conversation {nativeSessionId}",
    resumeArgvTemplate: ["antigravity", "--conversation", "{nativeSessionId}"],
    notes: "Antigravity brain/<id>/.system_generated/logs/transcript.jsonl step log.",
  },
  {
    provider: "antigravity-cli",
    displayName: "Antigravity CLI",
    aliases: ["agy-cli"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: true,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: true,
    opaqueFields: ["thinking.signature"],
    defaultInstallRoot: "~/.antigravity/sessions",
    defaultArtifactPattern: "<sessionId>.jsonl[.zst]",
    resumeCommandTemplate: "agy --resume {nativeSessionId}",
    resumeArgvTemplate: ["agy", "--resume", "{nativeSessionId}"],
    notes: "Antigravity CLI JSONL or .jsonl.zst session log.",
  },
  {
    provider: "codexhost-antigravity",
    displayName: "CodexHost Antigravity",
    aliases: ["codexhost"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: true,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: true,
    opaqueFields: ["thinking.signature", "encrypted_content"],
    defaultInstallRoot: "~/.codexhost-antigravity/sessions",
    defaultArtifactPattern: "<sessionId>.jsonl[.zst]",
    resumeCommandTemplate: "codexhost --resume {nativeSessionId}",
    resumeArgvTemplate: ["codexhost", "--resume", "{nativeSessionId}"],
    notes: "CodexHost Antigravity JSONL or .jsonl.zst hosted session log.",
  },
  {
    provider: "omp",
    displayName: "Oh My Pi (OMP)",
    aliases: ["oh-my-pi"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: false,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: true,
    opaqueFields: ["thinking.signature"],
    defaultInstallRoot: "~/.omp/agent/sessions",
    defaultArtifactPattern: "<sessionId>.omp.jsonl",
    resumeCommandTemplate: "omp --session {primaryPath}",
    resumeArgvTemplate: ["omp", "--session", "{primaryPath}"],
    notes: "Tree-structured parentId JSONL preserving inactive branches alongside activeLeafId.",
  },
  {
    provider: "ds-bot",
    displayName: "DS Bot",
    aliases: ["dsbot", "deepseek-bot"],
    storageKind: "jsonl",
    supportsSqliteMode: false,
    supportsZstdMode: true,
    supportsInactiveBranches: true,
    supportsOpaqueContinuation: false,
    opaqueFields: [],
    defaultInstallRoot: "~/.ds-bot/sessions",
    defaultArtifactPattern: "<sessionId>.jsonl[.zstd]",
    resumeCommandTemplate: "ds-bot --resume {nativeSessionId}",
    resumeArgvTemplate: ["ds-bot", "--resume", "{nativeSessionId}"],
    notes: "DS Bot channel-tagged JSONL or .jsonl.zstd session log (deduplicated from deepseek roots).",
  },
]);

const TARGET_BY_ID = new Map<BuiltinHarnessId, HarnessResumeTargetSpec>();
const ALIAS_TO_ID = new Map<string, BuiltinHarnessId>();

for (const target of HARNESS_RESUME_TARGETS) {
  TARGET_BY_ID.set(target.provider, target);
  ALIAS_TO_ID.set(target.provider, target.provider);
  for (const alias of target.aliases) {
    ALIAS_TO_ID.set(alias.toLowerCase(), target.provider);
  }
}

export function resolveBuiltinHarness(value: string): BuiltinHarnessId | undefined {
  return ALIAS_TO_ID.get(value.trim().toLowerCase());
}

export function getHarnessTarget(provider: string): HarnessResumeTargetSpec {
  const resolved = resolveBuiltinHarness(provider);
  if (!resolved) {
    throw new Error(
      `unsupported harness target "${provider}" (only the 18 built-in USL harnesses are supported)`,
    );
  }
  return TARGET_BY_ID.get(resolved)!;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function buildHarnessResumeCommand(
  provider: BuiltinHarnessId,
  params: {
    readonly nativeSessionId: string;
    readonly targetPath?: string;
    readonly cwd?: string;
  },
): HarnessResumeCommand {
  const spec = getHarnessTarget(provider);
  const replacements: Record<string, string> = {
    "{nativeSessionId}": params.nativeSessionId,
    "{primaryPath}": params.targetPath ?? params.nativeSessionId,
    "{{cwd}}": params.cwd ?? "",
  };

  const argv = spec.resumeArgvTemplate.map(token => {
    return replacements[token] ?? token;
  });

  const command = argv.map(shellQuote).join(" ");
  return {
    provider,
    nativeSessionId: params.nativeSessionId,
    command,
    argv,
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.targetPath ? { targetPath: params.targetPath } : {}),
  };
}
