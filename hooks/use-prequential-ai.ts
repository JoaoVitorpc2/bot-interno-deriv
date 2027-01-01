'use client';

import { useEffect, useRef, useState } from 'react';
import type { Tick } from '@deriv/core';
import { PrequentialEngine } from '@/lib/ai/prequential-engine';
import type { PrequentialSnapshot } from '@/lib/ai/prequential-engine';

/**
 * Bridges the existing live tick stream to the online evaluation engine.
 * Historical prices are replayed chronologically using test-then-train; after
 * that, each new live tick scores the previous live forecast.
 */
export function usePrequentialAi(
  symbol: string | null,
  prices: number[],
  pipSize: number,
  currentTick: Tick | null
): PrequentialSnapshot {
  const engineRef = useRef<PrequentialEngine>(new PrequentialEngine(pipSize));
  const symbolRef = useRef<string | null>(null);
  const initializedRef = useRef(false);
  const lastTickKeyRef = useRef<string | null>(null);
  const ticksSincePersistRef = useRef(0);
  const [snapshot, setSnapshot] = useState<PrequentialSnapshot>(
    engineRef.current.getSnapshot()
  );

  useEffect(() => {
    if (!symbol) return;

    if (symbolRef.current !== symbol) {
      symbolRef.current = symbol;
      initializedRef.current = false;
      lastTickKeyRef.current = null;
      ticksSincePersistRef.current = 0;
      engineRef.current.reset(pipSize);
      setSnapshot(engineRef.current.getSnapshot());
    }

    // Wait until useTicks has switched its feed to the selected market.
    if (!currentTick || currentTick.symbol !== symbol || prices.length < 20) return;

    const tickKey = `${currentTick.symbol}:${currentTick.epoch}:${currentTick.quote}`;
    if (!initializedRef.current) {
      let restored = false;
      try {
        const saved = window.localStorage.getItem(`bot-interno:prequential:v1:${symbol}`);
        if (saved) restored = engineRef.current.restoreState(saved);
      } catch {
        // Storage may be unavailable; start with the current live history.
      }
      const restoredSnapshot = restored ? engineRef.current.getSnapshot() : null;
      const initial = restoredSnapshot &&
        restoredSnapshot.sampleTicks >= 30 &&
        restoredSnapshot.evaluatedTicks >= 30
        ? restoredSnapshot
        : engineRef.current.prime(prices, pipSize);
      initializedRef.current = true;
      lastTickKeyRef.current = tickKey;
      setSnapshot(initial);
      return;
    }

    if (tickKey === lastTickKeyRef.current) return;
    lastTickKeyRef.current = tickKey;
    const nextSnapshot = engineRef.current.observe(currentTick.quote, pipSize);
    setSnapshot(nextSnapshot);
    ticksSincePersistRef.current += 1;
    if (ticksSincePersistRef.current >= 10) {
      try {
        window.localStorage.setItem(
          `bot-interno:prequential:v1:${symbol}`,
          engineRef.current.exportState()
        );
      } catch {
        // Storage may be disabled or full; online evaluation continues in memory.
      }
      ticksSincePersistRef.current = 0;
    }
  }, [symbol, prices, pipSize, currentTick?.symbol, currentTick?.epoch, currentTick?.quote]);

  useEffect(() => {
    const storedSymbol = symbol;
    return () => {
      if (!storedSymbol || !initializedRef.current) return;
      try {
        window.localStorage.setItem(
          `bot-interno:prequential:v1:${storedSymbol}`,
          engineRef.current.exportState()
        );
      } catch {
        // Storage is optional; the active session remains unaffected.
      }
    };
  }, [symbol]);

  return snapshot;
}
