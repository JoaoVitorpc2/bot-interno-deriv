'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import type { DerivWS } from '@deriv/core';
import {
  advanceContractTickCount,
  isTerminalContractUpdate,
  normalizeOpenContractIds,
} from '@/lib/ai/contract-lifecycle';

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
  status: string | null;
  is_expired: number;
  is_sold: number;
  is_valid_to_sell: number;
  sell_price?: string | null;
  sell_time?: number | null;
  tick_count: number;
  tick_stream?: Array<{ epoch: number; tick: number; tick_display_value: string }>;
  entry_spot?: number;
  entry_spot_time?: number;
  entry_tick_time?: number;
  current_spot?: string | number;
  current_spot_time?: number;
  exit_spot?: number;
  exit_spot_time?: number;
  /** Count of per-contract live updates received after the entry snapshot. */
  monitor_ticks_after_entry?: number;
  /** Local time of the most recent per-contract update. */
  monitor_updated_at?: number;
}

export type ContractMonitoringStatus = 'DISCONNECTED' | 'STARTING' | 'HEALTHY' | 'DEGRADED';

export interface ContractMonitoringHealth {
  status: ContractMonitoringStatus;
  openContractCount: number;
  activeSubscriptions: number;
  pendingSubscriptions: number;
  failedSubscriptions: number;
  lastUpdateAt: number | null;
  lastError: string | null;
}

interface PortfolioReply {
  portfolio?: {
    contracts?: Array<{ contract_id?: number | string }>;
  };
}

interface OpenContractReply {
  proposal_open_contract?: OpenPosition & {
    contract_id?: number | string;
  };
}

const CLOSED_POSITION_TTL_MS = 1500;

const INITIAL_MONITORING: ContractMonitoringHealth = {
  status: 'DISCONNECTED',
  openContractCount: 0,
  activeSubscriptions: 0,
  pendingSubscriptions: 0,
  failedSubscriptions: 0,
  lastUpdateAt: null,
  lastError: null,
};

function normalizeContractId(value: unknown): number | null {
  const id = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function useOpenPositions(
  ws: DerivWS | null,
  isConnected: boolean,
  isAuthenticated: boolean
) {
  const [positions, setPositions] = useState<OpenPosition[]>([]);
  const [monitoring, setMonitoring] = useState<ContractMonitoringHealth>(INITIAL_MONITORING);
  const removalTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const scheduleRemoval = useCallback((contractId: number) => {
    const existing = removalTimers.current.get(contractId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      setPositions((previous) => previous.filter((position) => position.contract_id !== contractId));
      removalTimers.current.delete(contractId);
    }, CLOSED_POSITION_TTL_MS);

    removalTimers.current.set(contractId, timer);
  }, []);

  useEffect(() => {
    if (!ws || !isConnected || !isAuthenticated) {
      setPositions([]);
      setMonitoring(INITIAL_MONITORING);
      return;
    }

    let active = true;
    let portfolioLoaded = false;
    let discoveryReady = false;
    let lastUpdateAt: number | null = null;
    let lastError: string | null = null;
    let discoveryUnsubscribe: (() => Promise<void>) | null = null;

    const subscriptions = new Map<number, () => Promise<void>>();
    const pending = new Set<number>();
    const openIds = new Set<number>();
    const failedIds = new Set<number>();
    const terminalIds = new Set<number>();
    const retryAttempts = new Map<number, number>();
    const retryTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const tickCounts = new Map<number, number>();
    let portfolioDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let portfolioRequestInFlight = false;

    const publishHealth = () => {
      if (!active) return;
      const degraded = failedIds.size > 0 || !!lastError;
      setMonitoring({
        status: degraded
          ? 'DEGRADED'
          : !portfolioLoaded || !discoveryReady || pending.size > 0
            ? 'STARTING'
            : 'HEALTHY',
        openContractCount: openIds.size,
        activeSubscriptions: subscriptions.size,
        pendingSubscriptions: pending.size,
        failedSubscriptions: failedIds.size,
        lastUpdateAt,
        lastError,
      });
    };

    const upsertPosition = (contract: OpenPosition, tickCount?: number) => {
      const contractId = normalizeContractId(contract.contract_id);
      if (contractId === null) return;
      setPositions((previous) => {
        const existing = previous.find((position) => position.contract_id === contractId);
        const next = {
          ...existing,
          ...contract,
          contract_id: contractId,
          ...(tickCount !== undefined ? { monitor_ticks_after_entry: tickCount } : {}),
          monitor_updated_at: Date.now(),
        } as OpenPosition;
        const remaining = previous.filter((position) => position.contract_id !== contractId);
        return [...remaining, next];
      });
    };

    const markTerminal = (contractId: number) => {
      terminalIds.add(contractId);
      openIds.delete(contractId);
      failedIds.delete(contractId);
      const retry = retryTimers.get(contractId);
      if (retry) clearTimeout(retry);
      retryTimers.delete(contractId);
      const unsubscribe = subscriptions.get(contractId);
      if (unsubscribe) {
        subscriptions.delete(contractId);
        void unsubscribe();
      }
      scheduleRemoval(contractId);
      publishHealth();
    };

    const scheduleRetry = (contractId: number) => {
      if (!active || terminalIds.has(contractId) || retryTimers.has(contractId)) return;
      const attempt = retryAttempts.get(contractId) ?? 0;
      retryAttempts.set(contractId, attempt + 1);
      const delay = Math.min(3000 * (2 ** Math.min(attempt, 4)), 30_000);
      const timer = setTimeout(() => {
        retryTimers.delete(contractId);
        void ensureContractSubscription(contractId);
      }, delay);
      retryTimers.set(contractId, timer);
    };

    const handleContractUpdate = (
      contract: OpenPosition,
      contractId: number,
      isInitialUpdate: boolean
    ) => {
      if (!active || terminalIds.has(contractId)) return;
      const receivedId = normalizeContractId(contract.contract_id);
      if (receivedId !== contractId) return;

      lastUpdateAt = Date.now();
      const previousTickCount = tickCounts.get(contractId) ?? 0;
      const nextTickCount = advanceContractTickCount(
        previousTickCount,
        isInitialUpdate,
        contract
      );
      tickCounts.set(contractId, nextTickCount);
      upsertPosition(contract, nextTickCount);

      if (isTerminalContractUpdate(contract)) {
        markTerminal(contractId);
      } else {
        openIds.add(contractId);
        publishHealth();
      }
    };

    const ensureContractSubscription = (contractId: number) => {
      if (
        !active ||
        terminalIds.has(contractId) ||
        subscriptions.has(contractId) ||
        pending.has(contractId)
      ) return;

      pending.add(contractId);
      failedIds.delete(contractId);
      publishHealth();

      let isInitialUpdate = true;
      const subscribe = async () => {
        try {
          const subscription = await ws.subscribe(
            { proposal_open_contract: 1, contract_id: contractId },
            (data) => {
              if (data.msg_type !== 'proposal_open_contract') return;
              const contract = data.proposal_open_contract as OpenPosition | undefined;
              if (!contract) return;
              handleContractUpdate(contract, contractId, isInitialUpdate);
              isInitialUpdate = false;
            }
          );

          if (!active || terminalIds.has(contractId)) {
            await subscription.unsubscribe();
            return;
          }
          if (!subscription.subscriptionId) {
            throw new Error('A Deriv não confirmou o ID da assinatura.');
          }

          subscriptions.set(contractId, subscription.unsubscribe);
          failedIds.delete(contractId);
          retryAttempts.delete(contractId);
          lastError = null;
          publishHealth();
        } catch (error) {
          if (!active || terminalIds.has(contractId)) return;
          failedIds.add(contractId);
          lastError = error instanceof Error
            ? 'Contrato ' + contractId + ': ' + error.message
            : 'Falha ao assinar o contrato ' + contractId + '.';
          publishHealth();

          // A one-shot read distinguishes a closed contract from a temporarily
          // unavailable stream. It does not replace the individual subscription.
          try {
            const detail = await ws.send<OpenContractReply>({
              proposal_open_contract: 1,
              contract_id: contractId,
            });
            if (!active) return;
            const contract = detail.proposal_open_contract;
            if (contract && normalizeContractId(contract.contract_id) === contractId) {
              upsertPosition(contract as OpenPosition, tickCounts.get(contractId) ?? 0);
              if (isTerminalContractUpdate(contract)) {
                markTerminal(contractId);
                return;
              }
              openIds.add(contractId);
            }
          } catch {
            // The bounded retry below will try this exact contract ID again.
          }
          scheduleRetry(contractId);
        } finally {
          pending.delete(contractId);
          publishHealth();
        }
      };

      void subscribe();
    };

    const schedulePortfolioDiscovery = () => {
      if (!active || discoveryReady || portfolioDiscoveryTimer) return;
      portfolioDiscoveryTimer = setTimeout(() => {
        portfolioDiscoveryTimer = null;
        void loadPortfolio();
      }, 10_000);
    };

    const loadPortfolio = async () => {
      if (!active || portfolioRequestInFlight) return;
      portfolioRequestInFlight = true;
      try {
        const reply = await ws.send<PortfolioReply>({ portfolio: 1 });
        if (!active) return;
        const contracts = reply.portfolio?.contracts;
        if (!Array.isArray(contracts)) {
          throw new Error('A Deriv não retornou a lista de posições abertas.');
        }
        portfolioLoaded = true;
        for (const contractId of normalizeOpenContractIds(contracts)) {
          if (terminalIds.has(contractId)) continue;
          openIds.add(contractId);
          ensureContractSubscription(contractId);
        }
        if (discoveryReady) lastError = null;
        publishHealth();
      } catch (error) {
        if (!active) return;
        lastError = error instanceof Error
          ? 'Portfólio: ' + error.message
          : 'Não foi possível consultar o portfólio.';
        publishHealth();
      } finally {
        portfolioRequestInFlight = false;
        if (!discoveryReady) schedulePortfolioDiscovery();
      }
    };

    const handleDiscoveryUpdate = (data: Record<string, unknown>) => {
      if (data.msg_type !== 'proposal_open_contract') return;
      const contract = data.proposal_open_contract as OpenPosition | undefined;
      if (!contract) return;
      const contractId = normalizeContractId(contract.contract_id);
      if (contractId === null) return;

      if (isTerminalContractUpdate(contract)) {
        upsertPosition(contract, tickCounts.get(contractId) ?? 0);
        lastUpdateAt = Date.now();
        markTerminal(contractId);
        return;
      }

      openIds.add(contractId);
      ensureContractSubscription(contractId);
      publishHealth();
    };

    // Subscribe once without contract_id only to discover positions that appear
    // after startup. Each discovered position is then followed by its own
    // proposal_open_contract subscription carrying the exact contract_id.
    void ws.subscribe(
      { proposal_open_contract: 1 },
      handleDiscoveryUpdate
    ).then((subscription) => {
      if (!active) {
        void subscription.unsubscribe();
        return;
      }
      if (!subscription.subscriptionId) {
        lastError = 'Fluxo de descoberta indisponível; verificando o portfolio a cada 10 segundos.';
        discoveryReady = false;
        schedulePortfolioDiscovery();
      } else {
        discoveryUnsubscribe = subscription.unsubscribe;
        discoveryReady = true;
        lastError = null;
        if (portfolioDiscoveryTimer) clearTimeout(portfolioDiscoveryTimer);
        portfolioDiscoveryTimer = null;
      }
      publishHealth();
    }).catch((error) => {
      if (!active) return;
      discoveryReady = false;
      lastError = error instanceof Error
        ? 'Descoberta de contratos: ' + error.message
        : 'Não foi possível iniciar a descoberta de contratos.';
      publishHealth();
      schedulePortfolioDiscovery();
    });

    // portfolio is the authoritative startup snapshot. If the all-open
    // discovery stream is unavailable (for example while no positions exist),
    // use a low-frequency portfolio check to discover contracts opened later.
    void loadPortfolio();

    return () => {
      active = false;
      retryTimers.forEach((timer) => clearTimeout(timer));
      retryTimers.clear();
      if (portfolioDiscoveryTimer) clearTimeout(portfolioDiscoveryTimer);
      portfolioDiscoveryTimer = null;
      removalTimers.current.forEach((timer) => clearTimeout(timer));
      removalTimers.current.clear();
      if (discoveryUnsubscribe) void discoveryUnsubscribe();
      for (const unsubscribe of subscriptions.values()) void unsubscribe();
      subscriptions.clear();
      pending.clear();
      setPositions([]);
      setMonitoring(INITIAL_MONITORING);
    };
  }, [ws, isConnected, isAuthenticated, scheduleRemoval]);

  return { positions, monitoring };
}
