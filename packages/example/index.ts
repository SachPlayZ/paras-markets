// Copy-me template for a deep module: small entry point, implementation in lib/.
import { slugWords } from "./lib/impl";

/** Turn a title into a URL slug. */
export function slugify(title: string): string {
  return slugWords(title).join("-");
}
