export const SCANNER_STREAM_WINDOW_SIZE = 24;
export const SCANNER_STREAM_ROTATION_MS = 20_000;

export interface ScannerStreamWindow {
  symbols: string[];
  nextOffset: number;
}

/**
 * Return one deterministic slice of a symbol universe, wrapping at the end.
 * Consecutive calls with the returned nextOffset traverse the entire universe
 * without gaps or duplicates before the next cycle starts.
 */
export function selectScannerStreamWindow(
  symbols: readonly string[],
  offset: number,
  requestedSize: number
): ScannerStreamWindow {
  if (symbols.length === 0) return { symbols: [], nextOffset: 0 };

  const size = Number.isFinite(requestedSize)
    ? Math.max(1, Math.min(symbols.length, Math.floor(requestedSize)))
    : 1;
  const start = Number.isFinite(offset)
    ? ((Math.floor(offset) % symbols.length) + symbols.length) % symbols.length
    : 0;
  const selected = Array.from(
    { length: size },
    (_, index) => symbols[(start + index) % symbols.length]
  );
  const nextOffset = size >= symbols.length ? 0 : (start + size) % symbols.length;
  return { symbols: selected, nextOffset };
}
