import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export type NetworkClass = "loopback" | "tailscale" | "rfc1918";

export interface MachineIdentity {
  machineId: string;
  label: string;
  hardwareFingerprintHash: string;
  createdAtMs: number;
  rotatedCount: number;
  remoteCursors: Record<string, number>;
  pullCursors: Record<string, number>;
}

export interface SyncWireRecord {
  seq: number;
  sessionId: string;
  kind: number;
  tsMs: number;
  bodyBase64: string;
}

export interface HandshakeResponse {
  ok: boolean;
  protocolVersion: string;
  serverMachineId: string;
  acceptedMachineId: string;
  serverNextSeq: number;
  lastAckedSourceSeq: number;
  capabilities: string[];
}

export interface PushBatchResponse {
  ok: boolean;
  deduplicated: boolean;
  acceptedRecords: number;
  skippedRecords: number;
  serverNextSeq: number;
  ackedSourceSeq: number;
  batchSha256: string;
}

export interface PullResponse {
  ok: boolean;
  serverMachineId: string;
  encoding: string;
  batchSha256: string;
  compressedBase64?: string;
  records?: SyncWireRecord[];
  recordCount: number;
  fromSeq: number;
  nextFromSeq: number;
  serverNextSeq: number;
  hasMore: boolean;
}

export type RemoteQueryPayload =
  | {
      kind: "sql";
      sql: string;
      params?: Array<string | number | boolean | null>;
      maxRows?: number;
      timeoutMs?: number;
    }
  | {
      kind: "sessionql";
      sessionql: string;
      parameters?: Record<string, unknown>;
      pageSize?: number;
      includeExplain?: boolean;
    }
  | { kind: "overview"; params?: Record<string, unknown> }
  | { kind: "fileHistory"; params: Record<string, unknown> }
  | { kind: "failures"; params?: Record<string, unknown> }
  | { kind: "recap"; params?: Record<string, unknown> };

export class NetworkPolicyError extends Error {
  readonly code = "network_policy_denied";
  constructor(message: string) {
    super(message);
    this.name = "NetworkPolicyError";
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Fail-closed network boundary check matching the Rust `remote_sync.rs` policy:
 * allows ONLY Loopback (`127.0.0.0/8`, `::1`), Tailscale (`100.64.0.0/10`,
 * `fd7a:115c:a1e0::/48`), and RFC1918 LAN (`10/8`, `172.16/12`, `192.168/16`).
 * Hard-rejects `0.0.0.0`, `::`, public IPs, and IPv4-mapped IPv6 (`::ffff:`).
 */
export function validateNetworkHost(rawHost: string): NetworkClass {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return "loopback";
  const ipVersion = isIP(host);
  if (ipVersion === 0) {
    throw new NetworkPolicyError(
      `host '${rawHost}' must be an explicit Loopback, Tailscale, or RFC1918 IP address`,
    );
  }
  if (ipVersion === 4) {
    const octets = host.split(".").map(Number);
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new NetworkPolicyError(`invalid IPv4 address: ${host}`);
    }
    const [a, b] = octets;
    if (a === 0 && b === 0 && octets[2] === 0 && octets[3] === 0) {
      throw new NetworkPolicyError("wildcard address 0.0.0.0 is forbidden");
    }
    if (a === 127) return "loopback";
    if (a === 100 && (b & 0xc0) === 64) return "tailscale";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return "rfc1918";
    }
    throw new NetworkPolicyError(
      `IPv4 address ${host} is outside Loopback, Tailscale (100.64.0.0/10), and RFC1918 LAN ranges`,
    );
  }

  // IPv6: explicitly reject IPv4-mapped addresses (::ffff:...)
  if (host.includes(".") || host.startsWith("::ffff:") || host.startsWith("0:0:0:0:0:ffff:")) {
    throw new NetworkPolicyError(`IPv4-mapped IPv6 address ${host} is explicitly rejected`);
  }
  if (host === "::" || host === "0:0:0:0:0:0:0:0") {
    throw new NetworkPolicyError("wildcard IPv6 address :: is forbidden");
  }
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return "loopback";
  }
  if (host.startsWith("fd7a:115c:a1e0:")) {
    return "tailscale";
  }
  throw new NetworkPolicyError(
    `IPv6 address ${host} is outside ::1 and Tailscale ULA (fd7a:115c:a1e0::/48)`,
  );
}

export function validateRemoteUrl(remoteUrl: string): { url: URL; networkClass: NetworkClass } {
  const url = new URL(remoteUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new NetworkPolicyError(`unsupported remote protocol: ${url.protocol}`);
  }
  const networkClass = validateNetworkHost(url.hostname);
  return { url, networkClass };
}

export function namespaceSessionId(machineId: string, sessionId: string): string {
  const prefix = `${machineId}@`;
  return sessionId.startsWith(prefix) ? sessionId : `${prefix}${sessionId}`;
}

export function detectHardwareFingerprint(override?: string): string {
  const explicit = override ?? process.env.SESDB_HARDWARE_FINGERPRINT_OVERRIDE;
  if (explicit && explicit.trim()) {
    return sha256Hex(explicit.trim());
  }
  if (process.platform === "darwin") {
    try {
      const stdout = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 2_000,
      });
      const match = stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) return sha256Hex(`macos:${match[1]}`);
    } catch {
      // fall through to portable fallback
    }
  }
  return sha256Hex(`fallback:${hostname()}`);
}

function generateMachineId(): string {
  return `m-${randomBytes(8).toString("hex")}`;
}

async function writeJsonPrivate(filePath: string, value: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, filePath);
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600);
  }
}

export class MachineIdentityManager {
  readonly #home: string;
  readonly #label: string;
  readonly #fingerprintOverride?: string;

  constructor(home: string, label = hostname(), fingerprintOverride?: string) {
    this.#home = home;
    this.#label = label;
    this.#fingerprintOverride = fingerprintOverride;
  }

  get filePath(): string {
    return join(this.#home, "remote", "machine.json");
  }

  async loadOrCreate(): Promise<{ identity: MachineIdentity; rotated: boolean }> {
    const currentFp = detectHardwareFingerprint(this.#fingerprintOverride);
    try {
      const raw = await readFile(this.filePath, "utf8");
      const existing = JSON.parse(raw) as MachineIdentity;
      if (existing.hardwareFingerprintHash !== currentFp) {
        const rotated: MachineIdentity = {
          ...existing,
          machineId: generateMachineId(),
          hardwareFingerprintHash: currentFp,
          rotatedCount: (existing.rotatedCount ?? 0) + 1,
          remoteCursors: {},
          pullCursors: {},
        };
        await writeJsonPrivate(this.filePath, rotated);
        return { identity: rotated, rotated: true };
      }
      return { identity: existing, rotated: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const created: MachineIdentity = {
      machineId: generateMachineId(),
      label: this.#label,
      hardwareFingerprintHash: currentFp,
      createdAtMs: Date.now(),
      rotatedCount: 0,
      remoteCursors: {},
      pullCursors: {},
    };
    await writeJsonPrivate(this.filePath, created);
    return { identity: created, rotated: false };
  }

  async rotateOnConflict(identity: MachineIdentity, remoteUrl?: string): Promise<MachineIdentity> {
    const next: MachineIdentity = {
      ...identity,
      machineId: generateMachineId(),
      rotatedCount: (identity.rotatedCount ?? 0) + 1,
      remoteCursors: { ...identity.remoteCursors },
      pullCursors: { ...identity.pullCursors },
    };
    if (remoteUrl) {
      delete next.remoteCursors[remoteUrl];
    } else {
      next.remoteCursors = {};
    }
    await writeJsonPrivate(this.filePath, next);
    return next;
  }

  async save(identity: MachineIdentity): Promise<void> {
    await writeJsonPrivate(this.filePath, identity);
  }
}

export interface RemoteSyncClientOptions {
  remoteUrl: string;
  token: string;
  home: string;
  label?: string;
  hardwareFingerprintOverride?: string;
  requestTimeoutMs?: number;
}

export class RemoteSyncClient {
  readonly baseUrl: string;
  readonly networkClass: NetworkClass;
  readonly identityManager: MachineIdentityManager;
  readonly #token: string;
  readonly #requestTimeoutMs: number;

  constructor(options: RemoteSyncClientOptions) {
    const { url, networkClass } = validateRemoteUrl(options.remoteUrl);
    this.baseUrl = url.origin;
    this.networkClass = networkClass;
    this.#token = options.token;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.identityManager = new MachineIdentityManager(
      options.home,
      options.label,
      options.hardwareFingerprintOverride,
    );
  }

  async status(): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.baseUrl}/v1/remote/status`, {
      redirect: "error",
      method: "GET",
      headers: { authorization: `Bearer ${this.#token}` },
      signal: AbortSignal.timeout(this.#requestTimeoutMs),
    });
    const payload = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(`remote status failed (${response.status}): ${JSON.stringify(payload)}`);
    }
    return payload;
  }

  async handshake(): Promise<{ response: HandshakeResponse; identity: MachineIdentity; rotated: boolean }> {
    let { identity, rotated } = await this.identityManager.loadOrCreate();
    for (let attempt = 0; attempt < 2; attempt++) {
      const { status, payload } = await this.#post("/v1/remote/handshake", {
        machineId: identity.machineId,
        hardwareFingerprintHash: identity.hardwareFingerprintHash,
        label: identity.label,
        protocolVersion: "sesdb.sync/v1",
      });
      if (status === 409 && payload.code === "machine_id_conflict" && attempt === 0) {
        identity = await this.identityManager.rotateOnConflict(identity, this.baseUrl);
        rotated = true;
        continue;
      }
      if (status !== 200) {
        throw new Error(`handshake failed (${status}): ${JSON.stringify(payload)}`);
      }
      return {
        response: payload as unknown as HandshakeResponse,
        identity,
        rotated,
      };
    }
    throw new Error("handshake failed after machine_id rotation");
  }

  async pushPlainBatch(
    records: SyncWireRecord[],
  ): Promise<{ response: PushBatchResponse; identity: MachineIdentity; rotated: boolean }> {
    let { identity, rotated } = await this.identityManager.loadOrCreate();
    const rawJson = JSON.stringify(records);
    const batchSha256 = sha256Hex(rawJson);

    for (let attempt = 0; attempt < 2; attempt++) {
      const { status, payload } = await this.#post("/v1/remote/push", {
        machineId: identity.machineId,
        hardwareFingerprintHash: identity.hardwareFingerprintHash,
        batchSha256,
        encoding: "plain",
        records,
      });
      if (status === 409 && payload.code === "machine_id_conflict" && attempt === 0) {
        identity = await this.identityManager.rotateOnConflict(identity, this.baseUrl);
        rotated = true;
        continue;
      }
      if (status !== 200) {
        throw new Error(`push failed (${status}): ${JSON.stringify(payload)}`);
      }
      const resp = payload as unknown as PushBatchResponse;
      if (records.length > 0) {
        identity.remoteCursors[this.baseUrl] = records[records.length - 1].seq + 1;
        await this.identityManager.save(identity);
      }
      return { response: resp, identity, rotated };
    }
    throw new Error("push failed after machine_id conflict rotation");
  }

  async pull(
    fromSeq = 0,
    options: { limit?: number; excludeMachineId?: string; compress?: boolean } = {},
  ): Promise<PullResponse> {
    const { status, payload } = await this.#post("/v1/remote/pull", {
      fromSeq,
      limit: options.limit ?? 500,
      ...(options.excludeMachineId ? { excludeMachineId: options.excludeMachineId } : {}),
      compress: options.compress ?? false,
    });
    if (status !== 200) {
      throw new Error(`pull failed (${status}): ${JSON.stringify(payload)}`);
    }
    return payload as unknown as PullResponse;
  }

  async query(query: RemoteQueryPayload, includePeers = false): Promise<Record<string, unknown>> {
    const { status, payload } = await this.#post("/v1/remote/query", {
      query,
      includePeers,
    });
    if (status !== 200) {
      throw new Error(`remote query failed (${status}): ${JSON.stringify(payload)}`);
    }
    return payload;
  }

  async #post(
    path: string,
    body: unknown,
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      redirect: "error",
      method: "POST",
      headers: {
        authorization: `Bearer ${this.#token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.#requestTimeoutMs),
    });
    const payload = (await response.json()) as Record<string, unknown>;
    return { status: response.status, payload };
  }
}
