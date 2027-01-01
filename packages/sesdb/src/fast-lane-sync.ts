import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { RemoteSyncClient, type PullResponse, type SyncWireRecord } from "./remote-client.js";

export const FAST_LANE_BUDGET_MS = 1500;

export interface FastLanePeer {
  url: string;
  token: string;
  fromSeq?: number;
  limit?: number;
}

export interface FastLaneDiagnostics {
  attempted: boolean;
  peersReached: number;
  recordsPulled: number;
  elapsedMs: number;
  timedOut: boolean;
  failedPeers?: number;
  errors?: string[];
}

export interface FastLaneOptions {
  home: string;
  peers: readonly FastLanePeer[];
  budgetMs?: number;
  now?: () => number;
  clientFactory?: (peer: FastLanePeer) => { pull(fromSeq?: number, options?: { limit?: number }): Promise<PullResponse> };
  /** Daemon-owned pull verifies and commits the delta and its cursor together. */
  pullPeer?: (peer: FastLanePeer, signal: AbortSignal) => Promise<number>;
  /** Optional consumer for standalone clients without a local daemon. */
  apply?: (records: SyncWireRecord[]) => Promise<void>;
}

/**
 * Pull all configured peer deltas concurrently under one hard wall-clock budget.
 * Errors and timeout intentionally fail open: the local query always proceeds.
 */
export async function runFastLaneSync(options: FastLaneOptions): Promise<FastLaneDiagnostics> {
  const now = options.now ?? Date.now;
  const started = now();
  const budgetMs = Math.max(1, Math.min(FAST_LANE_BUDGET_MS, options.budgetMs ?? FAST_LANE_BUDGET_MS));
  if (!options.peers.length) return { attempted: false, peersReached: 0, recordsPulled: 0, elapsedMs: now() - started, timedOut: false };
  const clientFactory = options.clientFactory ?? (peer => new RemoteSyncClient({ remoteUrl: peer.url, token: peer.token, home: options.home, requestTimeoutMs: budgetMs }));
  let timedOut = false;
  const controller = new AbortController();
  const errors: string[] = [];
  let peersReached = 0;
  let recordsPulled = 0;
  const operations = options.peers.map(async peer => {
    try {
      let count: number;
      if (options.pullPeer) {
        count = await options.pullPeer(peer, controller.signal);
      } else {
        const response = await clientFactory(peer).pull(peer.fromSeq ?? 0, { ...(peer.limit !== undefined ? { limit: peer.limit } : {}) });
        if (controller.signal.aborted) return;
        if (options.apply && response.records?.length) await options.apply(response.records);
        count = Number(response.recordCount ?? response.records?.length ?? 0);
      }
      if (!controller.signal.aborted) {
        peersReached++;
        if (Number.isFinite(count)) recordsPulled += count;
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof Error && (error.name === "TimeoutError" || ("code" in error && error.code === "peer_timeout"))) timedOut = true;
      let message = (error instanceof Error ? error.message : String(error))
        .replace(/(https?:\/\/)[^\s/?#]*@/gi, "$1[redacted]@")
        .replace(/(bearer\s+|(?:token|password|secret)\s*[:=]\s*)[^\s&]+/gi, "$1[redacted]");
      for (const { token } of options.peers) {
        if (token) message = message.replaceAll(token, "[redacted]");
      }
      errors.push(message);
    }
  });
  let timeout: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolve => {
    timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve();
    }, budgetMs);
  });
  await Promise.race([Promise.all(operations), deadline]);
  clearTimeout(timeout);
  const failedPeers = options.peers.length - peersReached;
  return {
    attempted: true, peersReached, recordsPulled,
    elapsedMs: Math.max(0, now() - started),
    timedOut,
    ...(failedPeers ? { failedPeers } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

export interface AutoSyncConfiguration {
  enabled: boolean;
  peers: FastLanePeer[];
}

/** Read optional config without making absence/corruption fatal to local queries. */
export async function loadAutoSyncConfiguration(home: string, explicitSync = false): Promise<AutoSyncConfiguration> {
  let enabled = explicitSync || process.env.SESDB_AUTO_SYNC === "1";
  let peers: FastLanePeer[] = [];
  try {
    const config = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as Record<string, unknown>;
    const remote = config.remote && typeof config.remote === "object" ? config.remote as Record<string, unknown> : {};
    enabled ||= remote.autoPullBeforeQuery === true;
    const rawPeers = Array.isArray(remote.peers) ? remote.peers : [];
    if (process.platform !== "win32" && rawPeers.some(p => typeof p?.token === "string" && p.token)) {
      const mode = (await stat(join(home, "config.json"))).mode & 0o777;
      if (mode !== 0o600) process.emitWarning("config.json contains peer credentials. Set permissions to 0600.");
    }
    peers = rawPeers.flatMap(peer => {
      if (!peer || typeof peer !== "object") return [];
      const value = peer as Record<string, unknown>;
      return typeof value.url === "string" && typeof value.token === "string"
        ? [{ url: value.url, token: value.token, ...(typeof value.fromSeq === "number" ? { fromSeq: value.fromSeq } : {}) }]
        : [];
    });
  } catch {
    // Local-only installations need no config file. Invalid remote config is a
    // fail-open no-op here; explicit `sesdb remote` still validates strictly.
  }
  if (!peers.length && process.env.SESDB_REMOTE_URL && process.env.SESDB_REMOTE_TOKEN) {
    peers = [{ url: process.env.SESDB_REMOTE_URL, token: process.env.SESDB_REMOTE_TOKEN }];
  }
  return { enabled, peers };
}

export function attachSyncDiagnostics<T>(result: T, sync: FastLaneDiagnostics | undefined): T {
  if (!sync || !result || typeof result !== "object" || Array.isArray(result)) return result;
  return { ...(result as Record<string, unknown>), sync } as T;
}
