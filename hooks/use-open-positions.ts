'use client';

import { useEffect, useState } from 'react';
import type { DerivWS } from '@deriv/core';
import { isContractClosed } from '../lib/open-contract-lifecycle.mjs';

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
  barrier: string | null | undefined;
  currency: string;
  date_start: number;
  date_expiry: number;
  status: string;
  is_expired: number;
  is_sold: number;
  is_valid_to_sell: number;
  tick_count: number;
  tick_stream?: Array<{ epoch: number; tick: number; tick_display_value: string }>;
  entry_spot?: number | string | null;
  entry_spot_time?: number;
  /** Legacy API field; retained only for old cached/chart data. */
  entry_tick_time?: number;
  current_spot_time?: number;
  exit_spot?: number | string | null;
  exit_spot_time?: number;
}

interface PortfolioResponse {
  portfolio?: { contracts?: Array<{ contract_id?: number | string }> };
}

const CLOSED_POSITION_TTL_MS = 1500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readContractId(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const raw = value.contract_id;
  const id = typeof raw === 'number' ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Restores positions from the authenticated portfolio snapshot, watches each
 * contract by ID, adds buys made after the snapshot, and releases each stream
 * as soon as Deriv reports a terminal state.
 */
export function useOpenPositions(
  ws: DerivWS | null,
  isConnected: boolean,
  isAuthenticated: boolean
) {
  const [positions, setPositions] = useState<OpenPosition[]>([]);
  const [settledRevision, setSettledRevision] = useState(0);

  useEffect(() => {
    if (!ws || !isConnected || !isAuthenticated) {
      setPositions([]);
      return;
    }

    let disposed = false;
    const pending = new Set<number>();
    const closedBeforeReady = new Set<number>();
    const closed = new Set<number>();
    const subscriptions = new Map<number, () => Promise<void>>();
    const timers = new Map<number, ReturnType<typeof setTimeout>>();

    const removeLater = (id: number) => {
      const old = timers.get(id);
      if (old) clearTimeout(old);
      timers.set(id, setTimeout(() => {
        setPositions(previous => previous.filter(position => position.contract_id !== id));
        timers.delete(id);
      }, CLOSED_POSITION_TTL_MS));
    };

    const watch = async (id: number): Promise<void> => {
      if (disposed || subscriptions.has(id) || pending.has(id) || closed.has(id)) return;
      pending.add(id);
      try {
        const stream = await ws.subscribe(
          { proposal_open_contract: 1, contract_id: id },
          message => {
            if (disposed || message.msg_type !== 'proposal_open_contract') return;
            const raw = message.proposal_open_contract;
            if (!isRecord(raw) || readContractId(raw) !== id) return;

            const contract = raw as unknown as OpenPosition;
            setPositions(previous => {
              const current = previous.find(position => position.contract_id === id);
              return [
                ...previous.filter(position => position.contract_id !== id),
                { ...current, ...contract } as OpenPosition,
              ];
            });

            if (isContractClosed(contract) && !closed.has(id)) {
              closed.add(id);
              setSettledRevision(revision => revision + 1);
              removeLater(id);
              const unsubscribe = subscriptions.get(id);
              if (unsubscribe) {
                subscriptions.delete(id);
                void unsubscribe();
              } else {
                // subscribe() calls the first handler before it returns its
                // unsubscribe function. Defer forget until that function exists.
                closedBeforeReady.add(id);
              }
            }
          }
        );

        pending.delete(id);
        if (disposed || closedBeforeReady.delete(id)) {
          await stream.unsubscribe();
          return;
        }
        subscriptions.set(id, stream.unsubscribe);
      } catch {
        pending.delete(id);
        // Reconciliation is retried on the next authenticated reconnect.
      }
    };

    // Register first so a buy racing the portfolio snapshot is still watched.
    const stopBuyListener = ws.onMessage(message => {
      if (message.msg_type !== 'buy') return;
      const id = readContractId(message.buy);
      if (id !== null) void watch(id);
    });

    // One initial snapshot per connection. Live updates use contract streams,
    // not repeated portfolio polling.
    ws.send<PortfolioResponse>({ portfolio: 1 }).then(response => {
      if (disposed) return;
      for (const item of response.portfolio?.contracts ?? []) {
        const id = readContractId(item);
        if (id !== null) void watch(id);
      }
    }).catch(() => {
      // Do not fabricate a closed state if portfolio is temporarily unavailable.
    });

    return () => {
      disposed = true;
      stopBuyListener();
      timers.forEach(clearTimeout);
      timers.clear();
      // Forget only subscriptions owned here; never cancel other components'
      // streams with connection-wide forget_all.
      subscriptions.forEach(unsubscribe => { void unsubscribe(); });
      subscriptions.clear();
      pending.clear();
      closedBeforeReady.clear();
      setPositions([]);
    };
  }, [ws, isConnected, isAuthenticated]);

  return { positions, settledRevision };
}
