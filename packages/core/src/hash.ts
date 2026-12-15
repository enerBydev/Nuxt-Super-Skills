/**
 * SHA-256 hashing and the documented text normalization used by the source
 * registry and lockfile.
 *
 * Two hashes exist and they are deliberately different:
 *
 * - **Byte hash** (`sha256`): SHA-256 over the exact bytes, no
 *   interpretation. Binary content is always hashed this way, so every byte
 *   matters.
 * - **Text hash** (`sha256Text`): SHA-256 over UTF-8 text after the exact
 *   normalization below. Text line endings are a checkout artifact, not
 *   content, so CRLF, CR and LF checkouts of the same text must agree.
 *
 * Text normalization is exactly:
 *
 * 1. Remove one leading U+FEFF byte-order mark, if present.
 * 2. Replace every CRLF (\u000D\u000A) with LF (\u000A).
 * 3. Replace every remaining lone CR (\u000D) with LF.
 *
 * Nothing else changes: no Unicode normalization (NFC/NFD), no whitespace or
 * trailing-newline trimming, no case folding, no re-encoding. A file that is
 * not valid UTF-8, or that contains a NUL byte, is binary and must use the
 * byte hash instead.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

/** Lowercase hexadecimal SHA-256 digest: exactly 64 characters. */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Content hash with the metadata needed to reproduce it. */
export interface ContentHash {
  /** Lowercase hexadecimal SHA-256 digest. */
  readonly sha256: string;
  /** Size in bytes of the hashed representation (normalized text or exact binary). */
  readonly bytes: number;
  /** True when the digest is over normalized text; false for binary bytes. */
  readonly text: boolean;
}

function toBytes(input: Uint8Array | string): Buffer {
  return typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
}

/**
 * SHA-256 over the exact bytes, or over the UTF-8 encoding of a string.
 *
 * Returns lowercase hexadecimal. This is the only hash used for binary
 * content and for integrity comparisons that must fail on any changed byte.
 */
export function sha256(input: Uint8Array | string): string {
  return createHash("sha256").update(toBytes(input)).digest("hex");
}

/**
 * Apply the documented text normalization: one leading BOM removed, CRLF and
 * lone CR converted to LF, nothing else.
 */
export function normalizeText(text: string): string {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return withoutBom.replace(/\r\n?/g, "\n");
}

/**
 * SHA-256 over UTF-8 text after `normalizeText`.
 *
 * Equal text with different line endings (LF, CRLF or CR) produces the same
 * digest; a trailing newline is significant and is never added or removed.
 */
export function sha256Text(text: string): string {
  return sha256(normalizeText(text));
}

/**
 * Decode bytes as strict UTF-8 text, or return `null` when the content is
 * binary: invalid UTF-8 or a NUL byte. NUL is rejected because it is a binary
 * marker even when the surrounding bytes happen to be valid UTF-8.
 *
 * A leading BOM is preserved (`ignoreBOM: true`), not silently consumed by
 * the decoder: `normalizeText` removes exactly one BOM, exactly like the
 * string API. This keeps string and UTF-8-byte hashing identical.
 */
export function decodeTextBytes(input: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** True when the bytes are strict UTF-8 text without a NUL byte. */
export function isTextBytes(input: Uint8Array): boolean {
  return decodeTextBytes(input) !== null;
}

/**
 * Hash content the way a lockfile entry records it.
 *
 * Text (strict UTF-8 without NUL) is hashed after normalization; binary
 * content is hashed byte for byte. `bytes` is the size of the hashed
 * representation, so a CRLF checkout and an LF checkout of the same text
 * report the same size and hash, while binary files keep their exact size.
 */
export function hashContent(input: Uint8Array | string): ContentHash {
  const bytes = toBytes(input);
  const text = typeof input === "string" ? (input.includes("\0") ? null : input) : decodeTextBytes(bytes);
  if (text === null) {
    return Object.freeze({ sha256: sha256(bytes), bytes: bytes.byteLength, text: false });
  }
  const normalized = normalizeText(text);
  return Object.freeze({
    sha256: sha256(normalized),
    bytes: Buffer.byteLength(normalized, "utf8"),
    text: true,
  });
}

/** Narrow a value to a lowercase hexadecimal SHA-256 digest. */
export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}
