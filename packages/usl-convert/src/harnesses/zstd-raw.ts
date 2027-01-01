/**
 * Zero-dependency RFC 8878 Zstandard Raw_Block frame encoder + fzstd decoder.
 *
 * Emits 100% standards-compliant Zstd frames (magic 0xFD2FB528, Single_Segment_Flag=1,
 * 4-byte Frame_Content_Size, Raw_Block chunks <= 128 KiB) that decode cleanly under
 * both `fzstd.decompress`, Node v24 `node:zlib.zstdDecompressSync`, and the standard
 * `zstd` CLI / Rust `zstd` crate.
 *
 * Pure TypeScript — strictly zero `node:*` imports.
 */

import { Decompress } from "fzstd";

export const ZSTD_MAGIC: readonly [number, number, number, number] = [0x28, 0xb5, 0x2f, 0xfd];
const MAX_RAW_BLOCK_SIZE = 128 * 1024; // RFC 8878 section 3.1.1.2.2

export function isZstdBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === ZSTD_MAGIC[0] &&
    bytes[1] === ZSTD_MAGIC[1] &&
    bytes[2] === ZSTD_MAGIC[2] &&
    bytes[3] === ZSTD_MAGIC[3]
  );
}

/**
 * Encode `input` bytes into a single valid RFC 8878 Zstandard frame using Raw_Block(s).
 */
export function encodeZstdRawFrame(input: Uint8Array): Uint8Array {
  const totalLen = input.byteLength;
  if (totalLen > 0xffffffff) {
    throw new RangeError("encodeZstdRawFrame supports frames up to 4 GiB");
  }

  // Frame_Header_Descriptor:
  //   bits 7..6: Frame_Content_Size_Flag = 0b10 (4-byte unsigned LE FCS)
  //   bit 5:     Single_Segment_Flag     = 1    (omits Window_Descriptor)
  //   bit 4:     Unused                  = 0
  //   bit 3:     Reserved                = 0
  //   bit 2:     Content_Checksum_Flag   = 0
  //   bits 1..0: Dictionary_ID_Flag      = 0
  const fhd = 0xa0;

  const blockCount = totalLen === 0 ? 1 : Math.ceil(totalLen / MAX_RAW_BLOCK_SIZE);
  const frameSize = 4 + 1 + 4 + blockCount * 3 + totalLen;
  const out = new Uint8Array(frameSize);

  let pos = 0;
  // Magic number (little-endian 0xFD2FB528)
  out[pos++] = ZSTD_MAGIC[0];
  out[pos++] = ZSTD_MAGIC[1];
  out[pos++] = ZSTD_MAGIC[2];
  out[pos++] = ZSTD_MAGIC[3];

  // Frame_Header_Descriptor
  out[pos++] = fhd;

  // Frame_Content_Size (4 bytes, little-endian)
  out[pos++] = totalLen & 0xff;
  out[pos++] = (totalLen >>> 8) & 0xff;
  out[pos++] = (totalLen >>> 16) & 0xff;
  out[pos++] = (totalLen >>> 24) & 0xff;

  if (totalLen === 0) {
    // Empty frame still requires one Last_Block Raw_Block of length 0.
    // Block_Header = (0 << 3) | (0 << 1) | 1 = 1
    out[pos++] = 1;
    out[pos++] = 0;
    out[pos++] = 0;
    return out;
  }

  let offset = 0;
  while (offset < totalLen) {
    const chunkLen = Math.min(MAX_RAW_BLOCK_SIZE, totalLen - offset);
    const isLast = offset + chunkLen >= totalLen;
    // Block_Header (24-bit LE): bit 0 = Last_Block, bits 2..1 = Block_Type (0 = Raw_Block), bits 23..3 = Block_Size
    const blockHeader = (chunkLen << 3) | (isLast ? 1 : 0);
    out[pos++] = blockHeader & 0xff;
    out[pos++] = (blockHeader >>> 8) & 0xff;
    out[pos++] = (blockHeader >>> 16) & 0xff;
    out.set(input.subarray(offset, offset + chunkLen), pos);
    pos += chunkLen;
    offset += chunkLen;
  }

  return out;
}

/**
 * Encode multiple chunks into a concatenated multi-frame Zstandard stream
 * (used by DeepSeek `.jsonl.zstd` append-frame session archives).
 */
export function encodeZstdMultiFrame(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) {
    return encodeZstdRawFrame(new Uint8Array(0));
  }
  const frames = chunks.map(encodeZstdRawFrame);
  const total = frames.reduce((sum, f) => sum + f.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const frame of frames) {
    out.set(frame, pos);
    pos += frame.byteLength;
  }
  return out;
}

const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/**
 * Decode single-frame or concatenated multi-frame Zstd stream via `fzstd`.
 */
export function decodeZstdBytes(input: Uint8Array): Uint8Array {
  if (input.byteLength === 0) return new Uint8Array(0);
  const frames = splitZstdFrames(input);
  // Stream one frame at a time, including frames with unknown content size.
  // Avoid fzstd's unbounded one-shot allocation for compressed blocks.
  let output = new Uint8Array(0);
  let used = 0;
  for (const frame of frames) {
    const decoder = new Decompress(chunk => {
      const next = used + chunk.length;
      if (next > MAX_SOURCE_BYTES) throw new RangeError("Zstd exceeds 64 MiB");
      if (next > output.length) {
        const grown = new Uint8Array(Math.min(MAX_SOURCE_BYTES, Math.max(next, output.length * 2)));
        grown.set(output);
        output = grown;
      }
      output.set(chunk, used);
      used = next;
    });
    decoder.push(frame, true);
  }
  return output.subarray(0, used);
}

/**
 * Split a concatenated multi-frame RFC 8878 Zstandard stream into individual frames
 * (supports Raw, RLE, and Compressed blocks, plus optional checksums and dict IDs).
 */
export function splitZstdFrames(bytes: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let total = 0;
  let pos = 0;
  while (pos < bytes.byteLength) {
    if (
      pos + 5 > bytes.byteLength ||
      bytes[pos] !== ZSTD_MAGIC[0] ||
      bytes[pos + 1] !== ZSTD_MAGIC[1] ||
      bytes[pos + 2] !== ZSTD_MAGIC[2] ||
      bytes[pos + 3] !== ZSTD_MAGIC[3]
    ) {
      throw new Error(`invalid Zstd frame magic at offset ${pos}`);
    }
    const start = pos;
    const fhd = bytes[pos + 4]!;
    const fcsFlag = (fhd >>> 6) & 0x03;
    const singleSegment = (fhd >>> 5) & 0x01;
    const checksumFlag = (fhd >>> 2) & 0x01;
    const dictFlag = fhd & 0x03;

    pos += 5;
    if (!singleSegment) {
      const descriptor = bytes[pos++]!;
      const base = 2 ** (10 + (descriptor >>> 3));
      if (base * (1 + (descriptor & 7) / 8) > MAX_SOURCE_BYTES) throw new RangeError("Zstd window exceeds 64 MiB");
    }
    pos += dictFlag === 3 ? 4 : dictFlag; // Dictionary_ID
    const width = fcsFlag === 0 ? singleSegment : 1 << fcsFlag;
    if (pos + width > bytes.length) throw new Error("truncated Zstd frame header");
    let declared = width === 2 ? 256 : 0;
    for (let i = 0; i < width; i++) declared += bytes[pos++]! * 256 ** i;
    if (total + declared > MAX_SOURCE_BYTES) throw new RangeError("Zstd content exceeds 64 MiB");
    let expanded = 0;

    let lastBlock = 0;
    while (!lastBlock) {
      if (pos + 3 > bytes.byteLength) {
        throw new Error(`truncated Zstd block header at offset ${pos}`);
      }
      const hdr = bytes[pos]! | (bytes[pos + 1]! << 8) | (bytes[pos + 2]! << 16);
      pos += 3;
      lastBlock = hdr & 1;
      const blockType = (hdr >>> 1) & 0x03;
      const blockSize = hdr >>> 3;
      if (blockType === 3) {
        throw new Error(`reserved Zstd block type at offset ${pos - 3}`);
      }
      if (blockSize > MAX_RAW_BLOCK_SIZE) throw new RangeError("invalid Zstd block size");
      if (blockType !== 2) expanded += blockSize;
      if (total + expanded > MAX_SOURCE_BYTES) throw new RangeError("Zstd content exceeds 64 MiB");
      const payloadSize = blockType === 1 ? 1 : blockSize;
      pos += payloadSize;
      if (pos > bytes.byteLength) {
        throw new Error(`truncated Zstd block payload at offset ${pos}`);
      }
    }
    total += Math.max(declared, expanded);
    if (checksumFlag) pos += 4;
    if (pos > bytes.byteLength) {
      throw new Error(`truncated Zstd checksum at offset ${pos}`);
    }
    frames.push(bytes.subarray(start, pos));
  }
  return frames;
}

/**
 * Count the number of concatenated Zstd frames in a raw-block / standard buffer
 * when inspecting multi-frame outputs in tests.
 */
export function countZstdMagicHeaders(bytes: Uint8Array): number {
  return splitZstdFrames(bytes).length;
}
