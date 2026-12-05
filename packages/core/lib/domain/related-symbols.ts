import type { MarketInfo } from "../ports";

/** Static Event-category → Perp symbol suggestions (BRIEF §7, Q13c). */
export const EVENT_CATEGORY_SYMBOLS: Readonly<Record<string, readonly string[]>> = {
  economics: ["BTC", "ETH", "SOL"],
  politics: ["BTC", "SOL"],
  "us-politics": ["BTC", "SOL"],
  elections: ["BTC", "SOL"],
  crypto: ["SOL", "BTC", "ETH"],
  tech: ["SOL", "NVDA", "AAPL"],
  business: ["NVDA", "AAPL", "TSLA"],
  sports: [],
  culture: [],
  weather: [],
};

/** Extra names that identify a symbol inside an Event or Market title. */
const SYMBOL_NAMES: Readonly<Record<string, readonly string[]>> = {
  BTC: ["bitcoin"],
  ETH: ["ethereum", "ether"],
  SOL: ["solana"],
  SUI: ["sui"],
  XRP: ["ripple"],
  DOGE: ["dogecoin"],
  AVAX: ["avalanche"],
  LINK: ["chainlink"],
  AAPL: ["apple"],
  NVDA: ["nvidia"],
  TSLA: ["tesla"],
  MSFT: ["microsoft"],
  GOOGL: ["google", "alphabet"],
  AMZN: ["amazon"],
  META: ["facebook"],
};

export interface RelatedSymbolInput {
  category?: string | null;
  title?: string | null;
  tags?: readonly string[];
  marketTitles?: readonly string[];
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordMatch = (text: string, alias: string) => new RegExp(`\\b${escapeRegex(alias)}\\b`, "i").test(text);

/**
 * Related Symbols: title matches against the active catalog, then the static
 * category map. Advisory only — the user may pick any active symbol.
 */
export function suggestRelatedSymbols(input: RelatedSymbolInput, markets: readonly MarketInfo[]): MarketInfo[] {
  const bySymbol = new Map(markets.map((m) => [m.symbol.toUpperCase(), m]));
  const picked: string[] = [];
  const add = (symbol: string) => {
    const s = symbol.toUpperCase();
    if (bySymbol.has(s) && !picked.includes(s)) picked.push(s);
  };

  const text = [input.title ?? "", ...(input.marketTitles ?? [])].join(" ");
  for (const m of markets) {
    const aliases = [m.symbol.toLowerCase(), ...(SYMBOL_NAMES[m.symbol.toUpperCase()] ?? [])];
    if (aliases.some((a) => wordMatch(text, a))) add(m.symbol);
  }

  for (const key of [input.category, ...(input.tags ?? [])]) {
    if (!key) continue;
    for (const symbol of EVENT_CATEGORY_SYMBOLS[key.toLowerCase()] ?? []) add(symbol);
  }

  return picked.map((s) => bySymbol.get(s)!);
}
