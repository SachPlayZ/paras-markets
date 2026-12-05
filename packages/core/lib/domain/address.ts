import { createPrivateKey, createPublicKey } from "node:crypto";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** DER PKCS8 header for a raw 32-byte ed25519 seed. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function base58Decode(s: string): Buffer | null {
  let n = 0n;
  for (const c of s) {
    const d = BASE58.indexOf(c);
    if (d < 0) return null;
    n = n * 58n + BigInt(d);
  }
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.unshift(Number(n & 0xffn));
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

export function base58Encode(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
  let out = "";
  for (; n > 0n; n /= 58n) out = BASE58[Number(n % 58n)] + out;
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** A base58 string that decodes to exactly 32 bytes: a Solana public key. */
export function isSolanaAddress(s: string): boolean {
  return s.length >= 32 && s.length <= 44 && base58Decode(s)?.length === 32;
}

/**
 * The public key (base58) of a Solana secret key given as a JSON byte array
 * (solana-keygen) or base58, 64 bytes (seed + public key) or a bare 32-byte
 * seed. Derived from the seed; the embedded public key is not trusted.
 */
export function addressFromSecretKey(secret: string): string {
  const trimmed = secret.trim();
  const bytes = trimmed.startsWith("[") ? Buffer.from(JSON.parse(trimmed) as number[]) : base58Decode(trimmed);
  if (!bytes || (bytes.length !== 64 && bytes.length !== 32)) throw new Error("Secret key must be 32 or 64 bytes");
  const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, bytes.subarray(0, 32)]), format: "der", type: "pkcs8" });
  return base58Encode(createPublicKey(key).export({ format: "der", type: "spki" }).subarray(12));
}
