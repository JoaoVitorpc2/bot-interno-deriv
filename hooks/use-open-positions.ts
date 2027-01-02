'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import type { DerivWS } from '@deriv/core';
import { isTerminalContractUpdate } from '@/lib/ai/contract-lifecycle';

export interface OpenPosition {
  contract_id: number;
  contract_type: string;
  buy_price: string;
  bid_price: string;
  payout: string;
  profit: string;
  profit_percentage: number;
  longcode: string;
  underlying_symbol: string;
  /** The proposal_open_contract schema allows null here. */
  barrier: string | null | undefined;
  currency: string;
  date_start: number;
  date_expiry: number;
  status: string | null;
  is_expired: number;
  is_sold: number;
  is_valid_to_sell: number;
  /** Exact early-sale price/time when supplied by proposal_open_contract. */
  sell_price?: string | null;
  sell_time?: number | null;
  tick_count: number;
  /** Live tick stream for a running tick contract — each entry is one elapsed tick. */
  tick_stream?: Array<{ epoch: number; tick: number; tick_display_value: string }>;
  /** Entry spot price — used for chart marker positioning. */
  entry_spot?: number;
  /** Entry tick epoch (seconds) — may differ slightly from date_start. */
  entry_tick_time?: number;
  /** Current spot epoch — used as the live currentEpoch for chart markers. */
  current_spot_time?: number;
  /** Exit spot price — populated on the final POC update when a contract closes. */
  exit_spot?: number;
  /** Exit spot epoch — populated on the final POC update when a contract closes. */
  exit_spot_time?: number;
}

// How long (ms) to keep a just-closed position in state so SmartCharts can
// render the exit spot and P&L label markers before removing it.
const CLOSED_POSITION_TTL_MS = 1500;

interface OpenContractSubscriptionReply {
  subscription?: { id?: string };
}

export function useOpenPositions(
  ws: DerivWS | null,
  isConnected: boolean,
  isAuthenticated: boolean
) {
  const [positions, setPositions] = useState<OpenPosition[]>([]);
  // Track pending removal timers keyed by contract_id
  const removalTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  const scheduleRemoval = useCallback((contractId: number) => {
    // Cancel any existing timer for this contract first
    const existing = removalTimers.current.get(contractId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      setPositions((prev) => prev.filter((p) => p.contract_id !== contractId));
      removalTimers.current.delete(contractId);
    }, CLOSED_POSITION_TTL_MS);

    removalTimers.current.set(contractId, timer);
  }, []);

  useEffect(() => {
    if (!ws || !isConnected || !isAuthenticated) {
      return () => { setPositions([]); };
    }

    // Own only this hook's subscription. Other components share the same socket.
    const timers = removalTimers.current;
    let active = true;
    let subscriptionId: string | null = null;

    // Use global message listener — each open contract has its own subscription.id
    // so we can't use ws.subscribe() for all of them; onMessage catches everything.
    const unsubscribeListener = ws.onMessage((data) => {
      if (data.msg_type !== 'proposal_open_contract') return;
      const contract = data.proposal_open_contract as OpenPosition | undefined;
      if (!contract) return;

      const isClosed = isTerminalContractUpdate(contract);

      setPositions((prev) => {
        const map = new Map(prev.map((p) => [p.contract_id, p]));
        // Always upsert the latest data (including exit_spot/exit_spot_time on close)
        map.set(contract.contract_id, contract);
        return Array.from(map.values());
      });

      if (isClosed) {
        // Schedule removal after TTL so exit markers are briefly visible
        scheduleRemoval(contract.contract_id);
      }
    });

    // Subscribe to the account's open contracts once. Remember the exact ID
    // returned by Deriv so cleanup cannot cancel another component's streams.
    void ws.send<OpenContractSubscriptionReply>({ proposal_open_contract: 1, subscribe: 1 })
      .then((reply) => {
        const nextSubscriptionId = reply.subscription?.id;
        if (!nextSubscriptionId) return;
        if (!active) {
          if (ws.isConnected) void ws.send({ forget: nextSubscriptionId }).catch(() => {});
          return;
        }
        subscriptionId = nextSubscriptionId;
      })
      .catch(() => {});

    return () => {
      active = false;
      unsubscribeListener();
      // Clear all pending removal timers on cleanup
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
      setPositions([]);
      // Forget only this hook's stream; forget_all would also cancel the bot's
      // dedicated per-contract settlement subscriptions on the shared socket.
      const currentSubscriptionId = subscriptionId;
      subscriptionId = null;
      if (currentSubscriptionId && ws.isConnected) {
        void ws.send({ forget: currentSubscriptionId }).catch(() => {});
      }
    };
  }, [ws, isConnected, isAuthenticated, scheduleRemoval]);

  return { positions };
}
