'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { sendProfitTableRequest } from '@/lib/ai/profit-table-budget';
import type { DerivWS } from '@deriv/core';

export interface ClosedPosition {
  contract_id: number;
  contract_type: string;
  buy_price: number;
  sell_price: number;
  payout: number;
  longcode: string;
  underlying_symbol: string;
  purchase_time: number;
  sell_time: number;
  shortcode: string;
  transaction_id: number;
  duration_type: string | null;
}

interface ProfitTableResponse {
  profit_table: {
    count: number;
    transactions: ClosedPosition[];
  };
}

export function useClosedPositions(
  ws: DerivWS | null,
  isConnected: boolean,
  isAuthenticated: boolean
) {
  const [positions, setPositions] = useState<ClosedPosition[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const lastFetchAtRef = useRef(0);
  const inFlightRef = useRef(false);

  const fetch = useCallback(async (force = false) => {
    if (!ws || !isConnected || !isAuthenticated || inFlightRef.current) return;
    // The journal also reads profit_table. Avoid duplicate polling from this hook
    // when the user changes tabs or when a position refresh is triggered.
    if (!force && Date.now() - lastFetchAtRef.current < 60_000) return;

    inFlightRef.current = true;
    lastFetchAtRef.current = Date.now();
    setIsLoading(true);
    try {
      const response = await sendProfitTableRequest(() => ws.send<ProfitTableResponse>({
        profit_table: 1,
        description: 1,
        sort: 'DESC',
        limit: 50,
      }));
      setPositions(response.profit_table?.transactions ?? []);
    } catch {
      // Keep the most recently fetched positions; a rate-limit response is not
      // treated as an empty history and the shared budget applies backoff.
    } finally {
      inFlightRef.current = false;
      setIsLoading(false);
    }
  }, [ws, isConnected, isAuthenticated]);

  useEffect(() => {
    fetch();
  }, [fetch]);

  return { positions, isLoading, refresh: fetch };
}
