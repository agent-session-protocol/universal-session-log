/**
 * Pure TypeScript, zero-dependency RFC 8785 JSON Canonicalization Scheme (JCS)
 * and FIPS 180-4 synchronous SHA-256 implementation.
 *
 * Strictly zero `node:*` imports — runs identically in Node.js and browsers.
 */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HEX_CHARS = "0123456789abcdef";

/**
 * Encode a JavaScript string as UTF-8 bytes without any Node-only globals.
 *
 * Lone (unpaired) UTF-16 surrogates are encoded as U+FFFD (`EF BF BD`), which is
 * exactly the WHATWG `TextEncoder` behaviour. The fallback path therefore yields
 * byte-identical output (and identical SHA-256 digests) in sandboxes that lack
 * `TextEncoder` (e.g. `vm` contexts, legacy webviews) and in modern runtimes.
 */
export function utf8Encode(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      } else {
        code = 0xfffd;
      }
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

/** Pure TypeScript synchronous SHA-256 returning 32 raw bytes. */
export function sha256Bytes(input: string | Uint8Array): Uint8Array {
  const data = typeof input === "string" ? utf8Encode(input) : input;
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = SHA256_INIT[0]!;
  let h1 = SHA256_INIT[1]!;
  let h2 = SHA256_INIT[2]!;
  let h3 = SHA256_INIT[3]!;
  let h4 = SHA256_INIT[4]!;
  let h5 = SHA256_INIT[5]!;
  let h6 = SHA256_INIT[6]!;
  let h7 = SHA256_INIT[7]!;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/** Pure TypeScript synchronous SHA-256 returning 64 lowercase hex characters. */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = sha256Bytes(input);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    hex += HEX_CHARS[(byte >>> 4) & 0x0f]! + HEX_CHARS[byte & 0x0f]!;
  }
  return hex;
}

/**
 * RFC 8785 §3.2.3 UTF-16 code unit ordering for object property names.
 */
export function compareUtf16CodeUnits(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/**
 * Policy for lone (unpaired) UTF-16 surrogates, which are not representable in
 * I-JSON (RFC 7493 §2.1) and therefore not canonicalizable under RFC 8785:
 *
 * - `"error"` (default, RFC 8785 strict): throw a `TypeError`.
 * - `"replace"`: substitute U+FFFD. The canonical bytes are identical to what
 *   `TextEncoder` produces for the raw string, so digests computed in this mode
 *   are stable across runtimes and equal to legacy digests.
 * - `"escape"`: emit `\udXXX` (ES2019 well-formed `JSON.stringify`). Lossless
 *   for storage, but not strictly RFC 8785; use only for serialization.
 */
export type JcsLoneSurrogatePolicy = "error" | "replace" | "escape";

export interface JcsOptions {
  readonly loneSurrogates?: JcsLoneSurrogatePolicy;
}

/** Return `true` when `value` contains an unpaired UTF-16 surrogate code unit. */
export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0xd800 || code > 0xdfff) continue;
    if (code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
    }
    return true;
  }
  return false;
}

/**
 * RFC 8785 §3.2.2.2 canonical JSON string serialization.
 */
function canonicalizeString(value: string, policy: JcsLoneSurrogatePolicy = "error"): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
        continue;
      }
      if (policy === "replace") {
        out += "\ufffd";
      } else if (policy === "escape") {
        out += "\\u" + code.toString(16).padStart(4, "0");
      } else {
        throw new TypeError(
          `RFC 8785 JCS cannot serialize lone UTF-16 surrogate U+${code.toString(16).toUpperCase()} at code unit ${i}`,
        );
      }
      continue;
    }
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code < 0x20) {
      out += "\\u00" + HEX_CHARS[(code >>> 4) & 0x0f]! + HEX_CHARS[code & 0x0f]!;
    } else {
      out += value[i]!;
    }
  }
  return out + '"';
}

/**
 * RFC 8785 §3.2.2.3 canonical JSON number serialization (ECMAScript ES6 Number::toString).
 */
function canonicalizeNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError(`RFC 8785 JCS cannot serialize non-finite number: ${String(value)}`);
  }
  if (Object.is(value, -0) || value === 0) {
    return "0";
  }
  return JSON.stringify(value);
}

/**
 * Serialize any JSON-compatible value according to RFC 8785 (JCS).
 *
 * Object members are ordered by UTF-16 code units (§3.2.3), numbers use the
 * ECMAScript `Number::toString` algorithm (§3.2.2.3, `-0` → `0`), and lone
 * surrogates are rejected unless an explicit `loneSurrogates` policy is given.
 */
export function jcsCanonicalize(value: unknown, options: JcsOptions = {}): string {
  return canonicalizeValue(value, options.loneSurrogates ?? "error", new Set<object>());
}

function canonicalizeValue(value: unknown, policy: JcsLoneSurrogatePolicy, seen: Set<object>): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "number") return canonicalizeNumber(value as number);
  if (kind === "string") return canonicalizeString(value as string, policy);
  if (kind === "bigint") {
    throw new TypeError("RFC 8785 JCS does not support BigInt values");
  }
  if (kind === "undefined" || kind === "function" || kind === "symbol") {
    return "null";
  }

  const obj = value as object;
  if (typeof (obj as { toJSON?: unknown }).toJSON === "function") {
    return canonicalizeValue((obj as { toJSON(): unknown }).toJSON(), policy, seen);
  }
  if (seen.has(obj)) {
    throw new TypeError("RFC 8785 JCS cannot serialize circular structure");
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        const item = obj[i];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") {
          parts.push("null");
        } else {
          parts.push(canonicalizeValue(item, policy, seen));
        }
      }
      return `[${parts.join(",")}]`;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUtf16CodeUnits);
    const entries: string[] = [];
    for (const key of keys) {
      const item = record[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        continue;
      }
      entries.push(`${canonicalizeString(key, policy)}:${canonicalizeValue(item, policy, seen)}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Compute the RFC 8785 JCS SHA-256 hex digest of a JSON value.
 *
 * Lone surrogates are hashed as U+FFFD (`"replace"` policy) so that real-world
 * session text truncated mid-surrogate-pair (common in JS harnesses that slice
 * by code unit) still yields a deterministic digest that is byte-identical
 * across `TextEncoder` and non-`TextEncoder` runtimes.
 */
export function jcsSha256(value: unknown): string {
  return sha256Hex(jcsCanonicalize(value, { loneSurrogates: "replace" }));
}

/** Compute a deterministic USF v1 turn ID (`lt1_<sha256>` for local, `pt1_<sha256>` for published). */
export function computeUsfTurnId(profile: "local" | "published", canonicalTurnBasis: unknown): string {
  const prefix = profile === "local" ? "lt1_" : "pt1_";
  return `${prefix}${jcsSha256(canonicalTurnBasis)}`;
}
