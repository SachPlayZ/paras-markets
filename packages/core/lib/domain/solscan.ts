/** Solscan link for a mainnet transaction signature; null when the value is not a signature string. */
export function solscanTxUrl(signature: unknown): string | null {
  return typeof signature === "string" && signature.length > 0 ? `https://solscan.io/tx/${signature}` : null;
}
