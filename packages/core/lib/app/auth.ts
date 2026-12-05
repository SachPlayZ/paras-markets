import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import type { Clock } from "../ports";
import type { Store } from "../store";

/** A challenge is good for 5 minutes; a session for 7 days. */
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;

export interface AuthOptions {
  store: Store;
  clock: Clock;
  /** HMAC key for session tokens (SESSION_SECRET), at least 32 chars. */
  secret: string;
  /** Domain named in the sign-in message, e.g. "paras.app". */
  domain: string;
}

export type Auth = ReturnType<typeof createAuth>;

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

/**
 * Sign-In With Solana: issue a one-use message for a wallet, verify the wallet's
 * ed25519 signature over exactly that message, then hand out an HMAC-signed
 * session token naming the wallet.
 */
export function createAuth(o: AuthOptions) {
  if (o.secret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");

  async function challenge(wallet: string): Promise<{ message: string; expiresAt: Date }> {
    if (!isWallet(wallet)) throw new AuthError("Invalid wallet address");
    const nonce = randomBytes(16).toString("hex");
    const issuedAt = o.clock.now();
    const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_TTL_MS);
    const message = [
      `${o.domain} wants you to sign in with your Solana account:`,
      wallet,
      "",
      "Sign in to Paras.",
      "",
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt.toISOString()}`,
      `Expiration Time: ${expiresAt.toISOString()}`,
    ].join("\n");
    await o.store.insertAuthNonce({ nonce, wallet, message, expiresAt }, issuedAt);
    return { message, expiresAt };
  }

  /** Verify a signed challenge; the nonce is consumed so a signature works once. */
  async function signIn(input: { message: string; signature: string }): Promise<{ wallet: string; token: string; expiresAt: Date }> {
    const nonce = /^Nonce: ([0-9a-f]{32})$/m.exec(input.message)?.[1];
    const issued = nonce ? await o.store.getAuthNonce(nonce) : null;
    if (!issued || issued.message !== input.message) throw new AuthError("Unknown sign-in message");
    if (!verifySignature(issued.wallet, input.message, input.signature)) throw new AuthError("Invalid signature");
    const at = o.clock.now();
    if (!(await o.store.consumeAuthNonce(issued.nonce, at))) throw new AuthError("Sign-in message expired or already used");
    const expiresAt = new Date(at.getTime() + SESSION_TTL_MS);
    return { wallet: issued.wallet, token: sessionToken(issued.wallet, expiresAt), expiresAt };
  }

  function sessionToken(wallet: string, expiresAt: Date): string {
    const body = `${wallet}.${expiresAt.getTime()}`;
    return `${body}.${mac(body)}`;
  }

  /** The signed-in wallet for a session token, or null if missing, forged, or expired. */
  function session(token: string | undefined | null): string | null {
    const parts = token?.split(".");
    if (parts?.length !== 3) return null;
    const [wallet, exp, sig] = parts as [string, string, string];
    const expected = Buffer.from(mac(`${wallet}.${exp}`));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    if (!(Number(exp) > o.clock.now().getTime())) return null;
    return wallet;
  }

  const mac = (body: string) => createHmac("sha256", o.secret).update(body).digest("base64url");

  return { challenge, signIn, session };
}

// --- ed25519 over base58 Solana addresses ------------------------------------

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** DER SPKI header for a raw 32-byte ed25519 public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function base58Decode(s: string): Buffer | null {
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

function isWallet(wallet: string): boolean {
  return wallet.length >= 32 && wallet.length <= 44 && base58Decode(wallet)?.length === 32;
}

function verifySignature(wallet: string, message: string, signature: string): boolean {
  const pubkey = base58Decode(wallet);
  const sig = base58Decode(signature);
  if (pubkey?.length !== 32 || sig?.length !== 64) return false;
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, pubkey]), format: "der", type: "spki" });
  return verify(null, Buffer.from(message, "utf8"), key, sig);
}
