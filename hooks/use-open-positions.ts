'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import type { DerivWS } from '@deriv/core';
import {
  advanceContractTickCount,
  buildContractUpdateHistoryRequest,
  buildPortfolioRequest,
  findClosedContractResult,
  isTerminalContractUpdate,
  normalizeAccountTransactionContractId,
  normalizeOpenContractIds,
  nextProfitTableOffset,
  parseContractMoney,
  PROFIT_TABLE_PAGE_SIZE,
} from '@/lib/ai/contract-lifecycle';
import type {
  AccountTransactionUpdate,
  ContractUpdateHistoryEntry,
} from '@/lib/ai/contract-lifecycle';
import { sendAccountHistoryRequest } from '@/lib/ai/profit-table-budget';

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
  entry_spot?: string | null;
  entry_spot_time?: number;
  current_spot?: string | null;
  current_spot_time?: number;
  exit_spot?: string | null;
  exit_spot_time?: number;
  /** Count of per-contract live updates received after the entry snapshot. */
  monitor_ticks_after_entry?: number;
  /** Local time of the most recent per-contract update. */
  monitor_updated_at?: number;
  /** Historical stop-loss/take-profit and other order changes for this ID. */
  contract_update_history?: ContractUpdateHistoryEntry[];
  contract_update_history_loaded?: boolean;
}

export type ContractMonitoringStatus = 'DISCONNECTED' | 'STARTING' | 'HEALTHY' | 'DEGRADED';

export interface ContractMonitoringHealth {
  status: ContractMonitoringStatus;
  openContractCount: number;
  activeSubscriptions: number;
  pendingSubscriptions: number;
  failedSubscriptions: number;
  transactionStreamReady: boolean;
  transactionEvents: number;
  contractUpdateHistoryLoaded: number;
  contractUpdateHistoryPending: number;
  contractUpdateHistoryFailed: number;
  lastUpdateAt: number | null;
  lastTransactionAt: number | null;
  lastError: string | null;
}

interface PortfolioReply {
  portfolio?: {
    contracts?: Array<{
      contract_id?: number | string;
      buy_price?: number | string;
      contract_type?: string;
      currency?: string;
      date_start?: number;
      expiry_time?: number;
      longcode?: string;
      underlying_symbol?: string;
    }>;
  };
}

interface OpenContractReply {
  proposal_open_contract?: Partial<OpenPosition> & {
    contract_id?: number | string;
    status?: string | null;
    profit?: string | number | null;
    sell_price?: string | number | null;
    sell_time?: number | null;
  };
}

interface ProfitTableReply {
  profit_table?: {
    transactions?: Array<{
      contract_id?: number | string | null;
      buy_price?: number | string | null;
      sell_price?: number | string | null;
      sell_time?: number | string | null;
    }>;
  };
}

interface ContractUpdateHistoryReply {
  contract_update_history?: ContractUpdateHistoryEntry[];
}

const CLOSED_POSITION_TTL_MS = 1500;

const INITIAL_MONITORING: ContractMonitoringHealth = {
  status: 'DISCONNECTED',
  openContractCount: 0,
  activeSubscriptions: 0,
  pendingSubscriptions: 0,
  failedSubscriptions: 0,
  transactionStreamReady: false,
  transactionEvents: 0,
  contractUpdateHistoryLoaded: 0,
  contractUpdateHistoryPending: 0,
  contractUpdateHistoryFailed: 0,
  lastUpdateAt: null,
  lastTransactionAt: null,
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
    let transactionStreamReady = false;
    let lastUpdateAt: number | null = null;
    let lastTransactionAt: number | null = null;
    let lastError: string | null = null;
    let transactionUnsubscribe: (() => Promise<void>) | null = null;
    let portfolioDiscoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let portfolioRequestInFlight = false;
    let historyQueue = Promise.resolve();

    const subscriptions = new Map<number, () => Promise<void>>();
    const pending = new Set<number>();
    const openIds = new Set<number>();
    const failedIds = new Set<number>();
    const terminalIds = new Set<number>();
    const retryAttempts = new Map<number, number>();
    const retryTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const tickCounts = new Map<number, number>();
    const historyQueued = new Set<number>();
    const historyPending = new Set<number>();
    const historyLoaded = new Set<number>();
    const historyFailed = new Set<number>();
    const transactionEvents = new Map<string, true>();
    const settlementRetryAttempts = new Map<number, number>();
    const settlementRetryTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const settlementRequests = new Set<number>();

    const publishHealth = () => {
      if (!active) return;
      const degraded = failedIds.size > 0 || !!lastError || !transactionStreamReady;
      setMonitoring({
        status: degraded
          ? 'DEGRADED'
          : !portfolioLoaded || pending.size > 0 || historyPending.size > 0
            ? 'STARTING'
            : 'HEALTHY',
        openContractCount: openIds.size,
        activeSubscriptions: subscriptions.size,
        pendingSubscriptions: pending.size,
        failedSubscriptions: failedIds.size,
        transactionStreamReady,
        transactionEvents: transactionEvents.size,
        contractUpdateHistoryLoaded: historyLoaded.size,
        contractUpdateHistoryPending: historyPending.size,
        contractUpdateHistoryFailed: historyFailed.size,
        lastUpdateAt,
        lastTransactionAt,
        lastError,
      });
    };

    const upsertPosition = (contract: Partial<OpenPosition> & { contract_id: number }, tickCount?: number) => {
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
      const settlementRetry = settlementRetryTimers.get(contractId);
      if (settlementRetry) clearTimeout(settlementRetry);
      settlementRetryTimers.delete(contractId);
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

    const queueContractUpdateHistory = (contractId: number) => {
      if (!active || historyQueued.has(contractId) || terminalIds.has(contractId)) return;
      historyQueued.add(contractId);
      historyPending.add(contractId);
      publishHealth();

      // Serialize this optional history call so a large portfolio does not
      // burst hundreds of account requests. This endpoint is audit metadata,
      // not evidence of a WIN/LOSS settlement.
      historyQueue = historyQueue.then(async () => {
        if (!active || terminalIds.has(contractId)) {
          historyPending.delete(contractId);
          publishHealth();
          return;
        }
        try {
          const reply = await ws.send<ContractUpdateHistoryReply>(
            buildContractUpdateHistoryRequest(contractId, 999)
          );
          if (!active) return;
          if (!Array.isArray(reply.contract_update_history)) {
            throw new Error('A Deriv não retornou o histórico de atualizações.');
          }
          historyLoaded.add(contractId);
          historyFailed.delete(contractId);
          setPositions((previous) => previous.map((position) =>
            position.contract_id === contractId
              ? {
                  ...position,
                  contract_update_history: reply.contract_update_history,
                  contract_update_history_loaded: true,
                }
              : position
          ));
        } catch {
          if (active) historyFailed.add(contractId);
        } finally {
          historyPending.delete(contractId);
          publishHealth();
        }
      });
    };

    const upsertSettledFromProfitTable = (
      contractId: number,
      result: { profit: number; sellPrice: number; sellTime: number | undefined },
      fallbackTime: number
    ) => {
      const buyPrice = Number((result.sellPrice - result.profit).toFixed(8));
      setPositions((previous) => {
        const existing = previous.find((position) => position.contract_id === contractId);
        const synthetic: OpenPosition = {
          contract_id: contractId,
          contract_type: existing?.contract_type ?? 'UNKNOWN',
          buy_price: existing?.buy_price ?? String(buyPrice),
          bid_price: String(result.sellPrice),
          payout: existing?.payout ?? String(result.sellPrice),
          profit: String(result.profit),
          profit_percentage: buyPrice > 0 ? (result.profit / buyPrice) * 100 : 0,
          longcode: existing?.longcode ?? '',
          underlying_symbol: existing?.underlying_symbol ?? '',
          barrier: existing?.barrier ?? null,
          currency: existing?.currency ?? 'USD',
          date_start: existing?.date_start ?? 0,
          date_expiry: existing?.date_expiry ?? fallbackTime,
          status: 'sold',
          is_expired: existing?.is_expired ?? 0,
          is_sold: 1,
          is_valid_to_sell: 0,
          sell_price: String(result.sellPrice),
          sell_time: result.sellTime ?? fallbackTime,
          ...(existing?.monitor_ticks_after_entry !== undefined
            ? { monitor_ticks_after_entry: existing.monitor_ticks_after_entry }
            : {}),
          contract_update_history: existing?.contract_update_history,
          contract_update_history_loaded: existing?.contract_update_history_loaded,
          monitor_updated_at: Date.now(),
        };
        return [...previous.filter((position) => position.contract_id !== contractId), synthetic];
      });
      markTerminal(contractId);
    };

    const reconcileClosedContract = async (
      contractId: number,
      purchaseTime?: number,
      transactionTime?: number,
      allowTerminal = false
    ): Promise<boolean> => {
      if (!active || (terminalIds.has(contractId) && !allowTerminal) || settlementRequests.has(contractId)) {
        return terminalIds.has(contractId);
      }
      settlementRequests.add(contractId);
      try {
        const knownStart = Number.isFinite(purchaseTime)
          ? Number(purchaseTime)
          : positions.find((position) => position.contract_id === contractId)?.date_start ?? 0;
        const dateFrom = String(Math.max(0, Math.floor(knownStart > 0 ? knownStart : Date.now() / 1000 - 90 * 24 * 60 * 60) - 60));
        const dateTo = String(Math.max(
          Math.floor(Date.now() / 1000),
          Number.isFinite(transactionTime) ? Number(transactionTime) : 0
        ));
        let offset = 0;

        while (active && (!terminalIds.has(contractId) || allowTerminal)) {
          const reply = await sendAccountHistoryRequest(() => ws.send<ProfitTableReply>({
            profit_table: 1,
            description: 1,
            date_from: dateFrom,
            date_to: dateTo,
            limit: PROFIT_TABLE_PAGE_SIZE,
            offset,
            sort: 'DESC',
          }));
          if (!active || (terminalIds.has(contractId) && !allowTerminal)) return terminalIds.has(contractId);

          const rows = reply.profit_table?.transactions ?? [];
          const result = findClosedContractResult(rows, contractId);
          if (result) {
            upsertSettledFromProfitTable(
              contractId,
              result,
              Number.isFinite(transactionTime) ? Number(transactionTime) : Math.floor(Date.now() / 1000)
            );
            settlementRetryAttempts.delete(contractId);
            return true;
          }

          const nextOffset = nextProfitTableOffset(offset, rows.length);
          if (nextOffset === null) return false;
          offset = nextOffset;
        }
        return terminalIds.has(contractId);
      } catch {
        return false;
      } finally {
        settlementRequests.delete(contractId);
      }
    };

    const scheduleSettlementRetry = (
      contractId: number,
      purchaseTime?: number,
      transactionTime?: number,
      allowTerminal = false
    ) => {
      if (!active || (terminalIds.has(contractId) && !allowTerminal) || settlementRetryTimers.has(contractId)) return;
      const attempt = settlementRetryAttempts.get(contractId) ?? 0;
      settlementRetryAttempts.set(contractId, attempt + 1);
      const delay = attempt === 0
        ? 1000
        : Math.min(2000 * (2 ** Math.min(attempt, 5)), 60_000);
      const timer = setTimeout(() => {
        settlementRetryTimers.delete(contractId);
        void reconcileClosedContract(contractId, purchaseTime, transactionTime, allowTerminal).then((found) => {
          if (!found) scheduleSettlementRetry(contractId, purchaseTime, transactionTime, allowTerminal);
        });
      }, delay);
      settlementRetryTimers.set(contractId, timer);
    };

    const handleTerminalContract = (
      contract: Omit<Partial<OpenPosition>, 'contract_id'> & { contract_id?: number | string },
      contractId: number,
      purchaseTime?: number,
      transactionTime?: number
    ) => {
      upsertPosition(
        { ...contract, contract_id: contractId },
        tickCounts.get(contractId) ?? 0
      );
      markTerminal(contractId);

      // A terminal flag closes the live monitor immediately. If the settlement
      // payload omitted financial fields, reconcile the exact ID in profit_table
      // without reopening the position or waiting for the next journal poll.
      if (
        parseContractMoney(contract.profit) === null ||
        parseContractMoney(contract.sell_price) === null
      ) {
        void reconcileClosedContract(contractId, purchaseTime, transactionTime, true).then((found) => {
          if (!found) scheduleSettlementRetry(contractId, purchaseTime, transactionTime, true);
        });
      }
    };

    const reconcileTransactionSell = async (transaction: AccountTransactionUpdate, contractId: number) => {
      const purchaseTime = Number.isFinite(transaction.purchase_time)
        ? Number(transaction.purchase_time)
        : undefined;
      const transactionTime = Number.isFinite(transaction.transaction_time)
        ? Number(transaction.transaction_time)
        : Math.floor(Date.now() / 1000);

      try {
        const detail = await ws.send<OpenContractReply>({
          proposal_open_contract: 1,
          contract_id: contractId,
        });
        if (!active || terminalIds.has(contractId)) return;
        const contract = detail.proposal_open_contract;
        if (contract && normalizeContractId(contract.contract_id) === contractId) {
          if (isTerminalContractUpdate(contract)) {
            handleTerminalContract(contract, contractId, purchaseTime, transactionTime);
            return;
          }
          upsertPosition(contract as OpenPosition, tickCounts.get(contractId) ?? 0);
        }
      } catch {
        // A recently settled contract may no longer be available from the open
        // contract endpoint. Its closed row is then fetched by exact ID below.
      }

      const found = await reconcileClosedContract(contractId, purchaseTime, transactionTime);
      if (!found) scheduleSettlementRetry(contractId, purchaseTime, transactionTime);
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
      const nextTickCount = advanceContractTickCount(previousTickCount, isInitialUpdate, contract);
      tickCounts.set(contractId, nextTickCount);
      upsertPosition(contract, nextTickCount);

      if (isInitialUpdate && !isTerminalContractUpdate(contract)) {
        queueContractUpdateHistory(contractId);
      }

      if (isTerminalContractUpdate(contract)) {
        handleTerminalContract(
          contract,
          contractId,
          Number.isFinite(contract.date_start) ? contract.date_start : undefined,
          Number.isFinite(contract.sell_time) ? contract.sell_time as number : undefined
        );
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
            // Retry the exact ID with bounded backoff.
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
      if (!active || (transactionStreamReady && portfolioLoaded) || portfolioDiscoveryTimer) return;
      portfolioDiscoveryTimer = setTimeout(() => {
        portfolioDiscoveryTimer = null;
        void loadPortfolio();
      }, 10_000);
    };

    const loadPortfolio = async () => {
      if (!active || portfolioRequestInFlight) return;
      portfolioRequestInFlight = true;
      try {
        const reply = await ws.send<PortfolioReply>(buildPortfolioRequest());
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
        if (transactionStreamReady) {
          lastError = null;
          if (portfolioDiscoveryTimer) clearTimeout(portfolioDiscoveryTimer);
          portfolioDiscoveryTimer = null;
        }
        publishHealth();
      } catch (error) {
        if (!active) return;
        lastError = error instanceof Error
          ? 'Portfólio: ' + error.message
          : 'Não foi possível consultar o portfólio.';
        publishHealth();
      } finally {
        portfolioRequestInFlight = false;
        if (!transactionStreamReady || !portfolioLoaded) schedulePortfolioDiscovery();
      }
    };

    const handleTransactionUpdate = (data: Record<string, unknown>) => {
      if (data.msg_type !== 'transaction') return;
      const transaction = data.transaction as AccountTransactionUpdate | undefined;
      if (!transaction) return;

      const contractId = normalizeAccountTransactionContractId(transaction);
      lastTransactionAt = Date.now();
      const transactionKey = transaction.transaction_id !== undefined
        ? String(transaction.transaction_id)
        : String(transaction.action ?? 'unknown') + ':' +
          String(contractId ?? 'account') + ':' +
          String(transaction.transaction_time ?? lastTransactionAt);
      transactionEvents.set(transactionKey, true);
      if (transactionEvents.size > 500) {
        const oldestKey = transactionEvents.keys().next().value;
        if (oldestKey !== undefined) transactionEvents.delete(oldestKey);
      }

      if (contractId !== null) {
        if (transaction.action === 'buy') {
          if (!terminalIds.has(contractId)) {
            openIds.add(contractId);
            ensureContractSubscription(contractId);
          }
        } else if (transaction.action === 'sell') {
          void reconcileTransactionSell(transaction, contractId);
        }
      }
      publishHealth();
    };

    const startTransactionStream = async () => {
      try {
        const subscription = await ws.subscribe(
          { transaction: 1 },
          handleTransactionUpdate
        );
        if (!active) {
          await subscription.unsubscribe();
          return;
        }
        if (!subscription.subscriptionId) {
          throw new Error('A Deriv não confirmou o ID do fluxo de transações.');
        }
        transactionUnsubscribe = subscription.unsubscribe;
        transactionStreamReady = true;
        lastError = null;
        if (portfolioLoaded) {
          if (portfolioDiscoveryTimer) clearTimeout(portfolioDiscoveryTimer);
          portfolioDiscoveryTimer = null;
        } else {
          schedulePortfolioDiscovery();
        }
        publishHealth();
      } catch (error) {
        if (!active) return;
        transactionStreamReady = false;
        lastError = error instanceof Error
          ? 'Fluxo de transações: ' + error.message
          : 'Não foi possível iniciar o fluxo de transações.';
        publishHealth();
        schedulePortfolioDiscovery();
      }
    };

    // Portfolio is the authoritative snapshot of all currently open contracts.
    // Every ID gets its own proposal_open_contract subscription.
    void loadPortfolio();
    // Transaction stream discovers subsequent buys and signals sells on every
    // symbol in the authenticated account.
    void startTransactionStream();

    return () => {
      active = false;
      retryTimers.forEach((timer) => clearTimeout(timer));
      retryTimers.clear();
      settlementRetryTimers.forEach((timer) => clearTimeout(timer));
      settlementRetryTimers.clear();
      if (portfolioDiscoveryTimer) clearTimeout(portfolioDiscoveryTimer);
      portfolioDiscoveryTimer = null;
      removalTimers.current.forEach((timer) => clearTimeout(timer));
      removalTimers.current.clear();
      if (transactionUnsubscribe) void transactionUnsubscribe();
      for (const unsubscribe of subscriptions.values()) void unsubscribe();
      subscriptions.clear();
      pending.clear();
      setPositions([]);
      setMonitoring(INITIAL_MONITORING);
    };
  }, [ws, isConnected, isAuthenticated, scheduleRemoval]);

  return { positions, monitoring };
}
