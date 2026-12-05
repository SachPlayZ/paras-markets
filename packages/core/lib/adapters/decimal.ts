/** Convert an exchange decimal (number or string) to integer millionths: micro-USD for prices, ppm for fees. */
export function decimalToMicro(value: number | string): bigint {
  const text = typeof value === "number" ? value.toFixed(6) : value.trim();
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) {
    const n = Number(text);
    if (!Number.isFinite(n)) throw new Error(`Invalid decimal ${text}`);
    return decimalToMicro(n);
  }
  const negative = m[1] === "-";
  const whole = BigInt(m[2]!);
  const decimals = m[3] ?? "";
  const micro = whole * 1_000_000n + BigInt((decimals.padEnd(6, "0").slice(0, 6) || "0"));
  const rounded = decimals.length > 6 && decimals[6]! >= "5" ? micro + 1n : micro;
  return negative ? -rounded : rounded;
}
