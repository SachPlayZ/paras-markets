/** Highest isolated sub-account index Phoenix accepts (Rise SDK `MAX_SUBACCOUNTS`). Index 0 is the cross account. */
export const MAX_SUBACCOUNT_INDEX = 100;

/** The lowest index in 1..MAX not in `used`, or null when all are taken. */
export function allocateSubaccountIndex(used: Iterable<number>): number | null {
  const taken = new Set(used);
  for (let i = 1; i <= MAX_SUBACCOUNT_INDEX; i++) if (!taken.has(i)) return i;
  return null;
}
