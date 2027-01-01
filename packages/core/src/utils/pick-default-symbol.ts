import type { ActiveSymbol } from '../types';

const isOpen = (s: ActiveSymbol) => s.exchange_is_open === 1;

const fromFavorites = (symbols: ActiveSymbol[]): ActiveSymbol | undefined => {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem('cq-favorites');
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, string[]>;
    const favorites: string[] = parsed['chartTitle&Comparison'] ?? [];
    for (const fav of favorites) {
      const match = symbols.find((s) => s.underlying_symbol === fav && isOpen(s));
      if (match) return match;
    }
  } catch {
    // malformed localStorage entry — ignore
  }
  return undefined;
};

/**
 * Chooses one instrument for the chart only. This choice never filters the
 * independent multi-market scanner or the coordinator's analysis universe.
 *
 * Priority:
 * 1. Explicit chart symbol from the URL, if currently open.
 * 2. First open symbol in the user's SmartChart favorites.
 * 3. First open random-index symbol.
 * 4. First open major-pairs symbol.
 * 5. First other open symbol (no hard-coded 1HZ100V preference).
 * 6. Any major-pairs symbol as a fallback.
 * 7. First available symbol.
 */
export function pickDefaultSymbol(
  symbols: ActiveSymbol[],
  preferredSymbol?: string
): ActiveSymbol {
  if (!symbols.length) throw new Error('No active symbols available');

  // 1. Preferred symbol (URL param / stored value) — must be open
  if (preferredSymbol) {
    const match = symbols.find((s) => s.underlying_symbol === preferredSymbol && isOpen(s));
    if (match) return match;
  }

  // 2. User's chart favorites (first open match)
  const fav = fromFavorites(symbols);
  if (fav) return fav;

  // 3. First open random_index symbol
  const randomIndex = symbols.find((s) => s.submarket === 'random_index' && isOpen(s) && s.underlying_symbol !== '1HZ100V');
  if (randomIndex) return randomIndex;

  // 4. First open major_pairs symbol
  const majorPairsOpen = symbols.find((s) => s.submarket === 'major_pairs' && isOpen(s));
  if (majorPairsOpen) return majorPairsOpen;

  // 5. Any other open symbol; do not privilege a hard-coded synthetic index.
  const firstOtherOpen = symbols.find((s) => isOpen(s) && s.underlying_symbol !== '1HZ100V');
  if (firstOtherOpen) return firstOtherOpen;

  // 6. Any major_pairs symbol (market may be closed)
  const majorPairsAny = symbols.find((s) => s.submarket === 'major_pairs');
  if (majorPairsAny) return majorPairsAny;

  // 7. Absolute fallback
  return symbols.find(isOpen) ?? symbols[0];
}
