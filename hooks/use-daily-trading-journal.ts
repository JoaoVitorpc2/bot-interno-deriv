'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DerivWS } from '@deriv/core';
import type { OpenPosition } from '@/hooks/use-open-positions';
import { sendAccountHistoryRequest, sendProfitTableRequest } from '@/lib/ai/profit-table-budget';
import { TradeOutcomeNetwork } from '@/lib/ai/trade-outcome-network';
import type {
  FamilyHourFeedback,
  TradeOutcomeNetworkSnapshot,
  TradeOutcomeRecord,
} from '@/lib/ai/trade-outcome-network';

interface ProfitTableTransaction {
  contract_id: number;
  contract_type: string;
  buy_price: number;
  sell_price: number;
  payout?: number;
  profit?: number;
  underlying_symbol: string;
  purchase_time: number;
  sell_time: number;
  shortcode?: string;
  transaction_id?: number;
  duration_type?: string | null;
}

interface ProfitTableResponse {
  profit_table?: {
    count?: number;
    transactions?: ProfitTableTransaction[];
  };
}

interface StatementTransaction {
  action_type: string;
  amount: number;
  balance_after?: number;
  contract_id?: number | null;
  transaction_id: number;
  transaction_time: number;
  longcode?: string;
}

interface StatementResponse {
  statement?: {
    count?: number;
    transactions?: StatementTransaction[];
  };
}

export interface DailyJournalTrade {
  id: string;
  contractId: number;
  symbol: string;
  contractType: string;
  buyPrice: number;
  sellPrice: number | null;
  profit: number | null;
  purchaseTime: number;
  sellTime: number | null;
  durationType: string | null;
  status: 'OPEN' | 'CLOSED';
}

export interface DailyJournalEvent {
  id: string;
  contractId: number | null;
  transactionId: number;
  actionType: 'buy' | 'sell';
  amount: number;
  balanceAfter: number | null;
  transactionTime: number;
  description: string | null;
}

export interface DailyJournalSnapshot {
  status: 'IDLE' | 'LOADING' | 'LIVE' | 'ERROR';
  dayKey: string;
  timeZone: string;
  accountKey: string | null;
  entriesToday: number;
  settledToday: number;
  openToday: number;
  winsToday: number;
  lossesToday: number;
  pnlToday: number;
  records: DailyJournalTrade[];
  /** Full closed-contract sample fetched for prequential and capital-policy learning (up to 90 days). */
  learningTrades: DailyJournalTrade[];
  eventsToday: DailyJournalEvent[];
  unresolvedSettlements: number;
  historyTruncated: boolean;
  statementTruncated: boolean;
  historyWarning: string | null;
  network: TradeOutcomeNetworkSnapshot;
  familyHourFeedback: FamilyHourFeedback[];
  lastUpdated: number | null;
  error: string | null;
}

const EMPTY_NETWORK = new TradeOutcomeNetwork().getSnapshot();

function localDayBounds(now: Date): { start: number; end: number; key: string } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const year = start.getFullYear();
  const month = String(start.getMonth() + 1).padStart(2, '0');
  const day = String(start.getDate()).padStart(2, '0');
  return {
    start: Math.floor(start.getTime() / 1000),
    end: Math.floor(now.getTime() / 1000),
    key: `${year}-${month}-${day}`,
  };
}

function hashKey(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isWithinDay(epoch: number | null, start: number, end: number): boolean {
  return epoch !== null && epoch >= start && epoch <= end;
}

function mapClosedTrade(row: ProfitTableTransaction): DailyJournalTrade | null {
  if (
    !Number.isFinite(row.contract_id) ||
    !Number.isFinite(row.purchase_time) ||
    !Number.isFinite(row.sell_time) ||
    !Number.isFinite(row.buy_price) ||
    !Number.isFinite(row.sell_price)
  ) return null;
  const profit = isNumber(row.profit) ? row.profit : row.sell_price - row.buy_price;
  return {
    id: String(row.contract_id),
    contractId: row.contract_id,
    symbol: row.underlying_symbol || '—',
    contractType: row.contract_type || 'UNKNOWN',
    buyPrice: row.buy_price,
    sellPrice: row.sell_price,
    profit,
    purchaseTime: row.purchase_time,
    sellTime: row.sell_time,
    durationType: row.duration_type ?? null,
    status: 'CLOSED',
  };
}

function mapOpenTrade(position: OpenPosition): DailyJournalTrade | null {
  const purchaseTime = Number(position.date_start);
  const buyPrice = Number(position.buy_price);
  if (!Number.isFinite(position.contract_id) || !Number.isFinite(purchaseTime) || !Number.isFinite(buyPrice)) return null;
  return {
    id: String(position.contract_id),
    contractId: position.contract_id,
    symbol: position.underlying_symbol || '—',
    contractType: position.contract_type || 'UNKNOWN',
    buyPrice,
    sellPrice: null,
    profit: Number.isFinite(Number(position.profit)) ? Number(position.profit) : null,
    purchaseTime,
    sellTime: null,
    durationType: null,
    status: 'OPEN',
  };
}

function toOutcomeRecord(trade: DailyJournalTrade): TradeOutcomeRecord | null {
  if (
    trade.status !== 'CLOSED' ||
    trade.sellPrice === null ||
    trade.profit === null ||
    trade.sellTime === null
  ) return null;
  return {
    id: trade.id,
    contractId: trade.contractId,
    symbol: trade.symbol,
    contractType: trade.contractType,
    buyPrice: trade.buyPrice,
    sellPrice: trade.sellPrice,
    profit: trade.profit,
    purchaseTime: trade.purchaseTime,
    sellTime: trade.sellTime,
    durationType: trade.durationType,
  };
}

export type DailyTradingJournalResult = DailyJournalSnapshot & {
  predictOutcome: (context: {
    symbol: string;
    contractType: string;
    amount: number;
    timestamp?: number;
  }) => number | null;
  refresh: () => Promise<void>;
};

export function useDailyTradingJournal(
  ws: DerivWS | null,
  isConnected: boolean,
  accountId: string | null,
  openPositions: OpenPosition[]
): DailyTradingJournalResult {
  const networkRef = useRef<TradeOutcomeNetwork>(new TradeOutcomeNetwork());
  const openPositionsRef = useRef(openPositions);
  const refreshingRef = useRef(false);
  const lastJournalRefreshAtRef = useRef(0);
  const restoredKeyRef = useRef<string | null>(null);
  const [state, setState] = useState<DailyJournalSnapshot>(() => {
    const now = new Date();
    const bounds = localDayBounds(now);
    return {
      status: 'IDLE',
      dayKey: bounds.key,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
      accountKey: null,
      entriesToday: 0,
      settledToday: 0,
      openToday: 0,
      winsToday: 0,
      lossesToday: 0,
      pnlToday: 0,
      records: [],
      learningTrades: [],
      eventsToday: [],
      unresolvedSettlements: 0,
      historyTruncated: false,
      statementTruncated: false,
      historyWarning: null,
      network: EMPTY_NETWORK,
      familyHourFeedback: [],
      lastUpdated: null,
      error: null,
    };
  });

  useEffect(() => { openPositionsRef.current = openPositions; }, [openPositions]);
  const openPositionSignature = useMemo(
    () => openPositions.map((position) => String(position.contract_id)).sort().join('|'),
    [openPositions]
  );
  const previousOpenPositionSignatureRef = useRef('');

  const storageKey = useMemo(
    () => accountId ? `bot-interno:trade-feedback:v1:${hashKey(accountId)}` : null,
    [accountId]
  );

  const refresh = useCallback(async () => {
    if (refreshingRef.current || Date.now() - lastJournalRefreshAtRef.current < 60_000) return;
    if (!ws || !isConnected || !accountId) {
      setState((current) => ({ ...current, status: 'IDLE', records: [], learningTrades: [], eventsToday: [], accountKey: null }));
      return;
    }

    refreshingRef.current = true;
    lastJournalRefreshAtRef.current = Date.now();
    setState((current) => ({ ...current, status: 'LOADING', error: null }));
    const now = new Date();
    const bounds = localDayBounds(now);
    // A 90-day window lets the learner pick up delayed settlements as well as today's entries.
    const queryFrom = Math.max(0, bounds.start - 90 * 24 * 60 * 60);
    const queryTo = Math.floor(now.getTime() / 1000);

    try {
      if (storageKey && restoredKeyRef.current !== storageKey) {
        networkRef.current = new TradeOutcomeNetwork();
        try {
          const saved = window.localStorage.getItem(storageKey);
          if (saved) networkRef.current.restoreState(saved);
        } catch {
          // Local persistence is optional; the live API remains the source of trade records.
        }
        restoredKeyRef.current = storageKey;
      }

      // `profit_table` has a 500-row page limit and shares a 30/minute bucket
      // with `statement` and `portfolio`. Fetch one 90-day page at most every
      // 10 minutes, merge it into a local account cache, and never page through
      // thousands of rows on every 2-minute journal refresh.
      const profitCacheKey = storageKey ? `${storageKey}:profit-table-cache:v1` : null;
      let cachedTrades: DailyJournalTrade[] = [];
      let cachedProfitFetchedAt = 0;
      let cachedHistoryTruncated = false;
      if (profitCacheKey) {
        try {
          const raw = window.localStorage.getItem(profitCacheKey);
          if (raw) {
            const parsed = JSON.parse(raw) as {
              version?: number;
              fetchedAt?: number;
              trades?: DailyJournalTrade[];
              truncated?: boolean;
            };
            if (parsed.version === 1 && Array.isArray(parsed.trades)) {
              cachedTrades = parsed.trades.filter((trade) =>
                trade && typeof trade.id === 'string' && Number.isFinite(trade.contractId) &&
                Number.isFinite(trade.purchaseTime) && Number.isFinite(trade.buyPrice) &&
                trade.status === 'CLOSED' && trade.sellPrice !== null && trade.sellTime !== null
              );
              cachedProfitFetchedAt = isNumber(parsed.fetchedAt) ? parsed.fetchedAt : 0;
              cachedHistoryTruncated = parsed.truncated === true;
            }
          }
        } catch {
          // Invalid/evicted local cache only means fewer historical training rows.
        }
      }

      let closedTradesCache = cachedTrades;
      let historyTruncated = cachedHistoryTruncated;
      let historyWarning: string | null = null;
      const shouldRefreshProfitTable = !cachedProfitFetchedAt ||
        Date.now() - cachedProfitFetchedAt >= 10 * 60 * 1000;

      if (shouldRefreshProfitTable) {
        try {
          const response = await sendProfitTableRequest(() => ws.send<ProfitTableResponse>({
            profit_table: 1,
            date_from: String(queryFrom),
            date_to: String(queryTo),
            description: 1,
            sort: 'DESC',
            limit: 500,
            offset: 0,
          }));
          const fetchedRows = (response.profit_table?.transactions ?? [])
            .map(mapClosedTrade)
            .filter((trade): trade is DailyJournalTrade => trade !== null);
          const mergedTrades = new Map<number, DailyJournalTrade>();
          for (const trade of cachedTrades) mergedTrades.set(trade.contractId, trade);
          for (const trade of fetchedRows) mergedTrades.set(trade.contractId, trade);
          closedTradesCache = Array.from(mergedTrades.values())
            .sort((left, right) => (left.sellTime ?? 0) - (right.sellTime ?? 0) || left.contractId - right.contractId)
            .slice(-5_000);
          historyTruncated = response.profit_table?.count !== undefined
            ? response.profit_table.count > 500
            : fetchedRows.length >= 500;
          if (historyTruncated) {
            historyWarning = 'A Deriv retornou até 500 contratos nesta sincronização. O histórico local foi preservado e será atualizado em intervalos, sem paginação repetitiva.';
          }
          if (profitCacheKey) {
            try {
              window.localStorage.setItem(profitCacheKey, JSON.stringify({
                version: 1,
                fetchedAt: Date.now(),
                truncated: historyTruncated,
                trades: closedTradesCache,
              }));
            } catch {
              historyWarning = 'O armazenamento local está cheio; o histórico continua disponível somente nesta sessão.';
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          historyWarning = cachedTrades.length > 0
            ? `A consulta de histórico da Deriv foi limitada temporariamente. Mantendo ${cachedTrades.length} contratos salvos; nova tentativa será espaçada. (${message})`
            : `A consulta de histórico da Deriv foi limitada temporariamente. O diário do dia continua funcionando. (${message})`;
          if (profitCacheKey) {
            try {
              window.localStorage.setItem(profitCacheKey, JSON.stringify({
                version: 1,
                fetchedAt: Date.now() - 8 * 60 * 1000,
                truncated: cachedHistoryTruncated,
                trades: cachedTrades,
              }));
            } catch {
              // Keep the warning in memory if local persistence is unavailable.
            }
          }
        }
      }

      const allRows: ProfitTableTransaction[] = closedTradesCache.map((trade) => ({
        contract_id: trade.contractId,
        contract_type: trade.contractType,
        buy_price: trade.buyPrice,
        sell_price: trade.sellPrice ?? 0,
        profit: trade.profit ?? 0,
        underlying_symbol: trade.symbol,
        purchase_time: trade.purchaseTime,
        sell_time: trade.sellTime ?? trade.purchaseTime,
        duration_type: trade.durationType,
      }));

      // Store today's statement events locally. The account-history endpoint
      // is queried once per journal refresh (2 minutes), not paged repeatedly.
      const statementCacheKey = storageKey ? `${storageKey}:statement-cache:${bounds.key}` : null;
      let cachedEvents: DailyJournalEvent[] = [];
      if (statementCacheKey) {
        try {
          const raw = window.localStorage.getItem(statementCacheKey);
          if (raw) {
            const parsed = JSON.parse(raw) as { version?: number; events?: DailyJournalEvent[] };
            if (parsed.version === 1 && Array.isArray(parsed.events)) {
              cachedEvents = parsed.events.filter((event) => event && typeof event.id === 'string' &&
                (event.actionType === 'buy' || event.actionType === 'sell') &&
                Number.isFinite(event.transactionTime));
            }
          }
        } catch {
          // Today's live statement can repopulate an invalid local cache.
        }
      }

      let statementRows: StatementTransaction[] = [];
      let statementTruncated = false;
      try {
        const response = await sendAccountHistoryRequest(() => ws.send<StatementResponse>({
          statement: 1,
          date_from: bounds.start,
          date_to: queryTo,
          description: 1,
          limit: 999,
          offset: 0,
        }));
        statementRows = response.statement?.transactions ?? [];
        statementTruncated = (response.statement?.count ?? statementRows.length) > 999;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        historyWarning = [historyWarning, `O extrato diário não atualizou nesta consulta; eventos locais foram mantidos. (${message})`]
          .filter(Boolean).join(' ');
      }

      const fetchedEvents: DailyJournalEvent[] = statementRows
        .filter((row) => (row.action_type === 'buy' || row.action_type === 'sell')
          && Number.isFinite(row.transaction_time)
          && row.transaction_time >= bounds.start
          && row.transaction_time <= bounds.end
          && Number.isFinite(row.amount))
        .map((row) => ({
          id: `${row.transaction_id}:${row.action_type}`,
          contractId: Number.isFinite(row.contract_id) ? Number(row.contract_id) : null,
          transactionId: row.transaction_id,
          actionType: row.action_type as 'buy' | 'sell',
          amount: row.amount,
          balanceAfter: isNumber(row.balance_after) ? row.balance_after : null,
          transactionTime: row.transaction_time,
          description: row.longcode ?? null,
        }));
      const eventMap = new Map<string, DailyJournalEvent>();
      for (const event of cachedEvents) eventMap.set(event.id, event);
      for (const event of fetchedEvents) eventMap.set(event.id, event);
      const eventsToday = Array.from(eventMap.values())
        .filter((event) => event.transactionTime >= bounds.start && event.transactionTime <= bounds.end)
        .sort((left, right) => right.transactionTime - left.transactionTime)
        .slice(0, 5_000);
      if (statementCacheKey) {
        try {
          window.localStorage.setItem(statementCacheKey, JSON.stringify({ version: 1, events: eventsToday }));
        } catch {
          historyWarning = [historyWarning, 'O armazenamento local não pôde guardar todo o extrato do dia.']
            .filter(Boolean).join(' ');
        }
      }
      const closed = allRows
        .map(mapClosedTrade)
        .filter((trade): trade is DailyJournalTrade => trade !== null)
        .sort((left, right) => (left.sellTime ?? 0) - (right.sellTime ?? 0) || left.contractId - right.contractId);

      // Replay by settlement time (when the label became knowable), not entry time.
      // Each unseen outcome is scored before its label updates the neural network.
      for (const trade of closed) {
        const outcome = toOutcomeRecord(trade);
        if (outcome) networkRef.current.observeClosedTrade(outcome);
      }

      const open = openPositionsRef.current
        .map(mapOpenTrade)
        .filter((trade): trade is DailyJournalTrade => trade !== null);
      const merged = new Map<number, DailyJournalTrade>();
      for (const trade of closed) merged.set(trade.contractId, trade);
      for (const trade of open) {
        if (!merged.has(trade.contractId)) merged.set(trade.contractId, trade);
      }

      const relevant = Array.from(merged.values())
        .filter((trade) =>
          isWithinDay(trade.purchaseTime, bounds.start, bounds.end) ||
          isWithinDay(trade.sellTime, bounds.start, bounds.end)
        )
        .sort((left, right) => right.purchaseTime - left.purchaseTime);
      const tradeEntryIds = new Set(
        relevant.filter((trade) => isWithinDay(trade.purchaseTime, bounds.start, bounds.end)).map((trade) => trade.contractId)
      );
      const tradeSettlementIds = new Set(
        relevant.filter((trade) => trade.status === 'CLOSED' && isWithinDay(trade.sellTime, bounds.start, bounds.end)).map((trade) => trade.contractId)
      );
      const statementBuyIds = new Set(eventsToday.filter((event) => event.actionType === 'buy' && event.contractId !== null).map((event) => event.contractId as number));
      const statementSellIds = new Set(eventsToday.filter((event) => event.actionType === 'sell' && event.contractId !== null).map((event) => event.contractId as number));
      const entryIds = new Set([...tradeEntryIds, ...statementBuyIds]);
      const settlementIds = new Set([...tradeSettlementIds, ...statementSellIds]);
      const settledTodayTrades = relevant.filter(
        (trade) => trade.status === 'CLOSED' && isWithinDay(trade.sellTime, bounds.start, bounds.end)
      );
      const openIds = new Set(
        relevant.filter((trade) => trade.status === 'OPEN' && isWithinDay(trade.purchaseTime, bounds.start, bounds.end)).map((trade) => trade.contractId)
      );
      for (const contractId of statementBuyIds) {
        if (!statementSellIds.has(contractId) && !tradeSettlementIds.has(contractId)) openIds.add(contractId);
      }
      const openToday = openIds.size;
      const winsToday = settledTodayTrades.filter((trade) => (trade.profit ?? 0) > 0).length;
      const lossesToday = settledTodayTrades.filter((trade) => (trade.profit ?? 0) < 0).length;
      const pnlToday = settledTodayTrades.reduce((sum, trade) => sum + (trade.profit ?? 0), 0);
      const matchedSettlementIds = new Set(settledTodayTrades.map((trade) => trade.contractId));
      const unresolvedSettlements = Array.from(statementSellIds).filter((id) => !matchedSettlementIds.has(id)).length;
      const network = networkRef.current.getSnapshot();

      if (storageKey) {
        try {
          window.localStorage.setItem(storageKey, networkRef.current.exportState());
        } catch {
          // A full or disabled browser storage must not block the journal.
        }
      }

      setState({
        status: 'LIVE',
        dayKey: bounds.key,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'local',
        accountKey: storageKey ? hashKey(accountId) : null,
        entriesToday: entryIds.size,
        settledToday: settlementIds.size,
        openToday,
        winsToday,
        lossesToday,
        pnlToday,
        records: relevant,
        learningTrades: closed,
        eventsToday,
        unresolvedSettlements,
        historyTruncated,
        statementTruncated,
        historyWarning,
        network,
        familyHourFeedback: networkRef.current.getFamilyHourFeedback(),
        lastUpdated: Date.now(),
        error: null,
      });
    } catch (error) {
      setState((current) => ({
        ...current,
        status: 'ERROR',
        error: error instanceof Error ? error.message : 'Não foi possível consultar o histórico diário da Deriv.',
      }));
    } finally {
      refreshingRef.current = false;
    }
  }, [ws, isConnected, accountId, storageKey]);

  useEffect(() => {
    if (!ws || !isConnected || !accountId) {
      setState((current) => ({ ...current, status: 'IDLE', records: [], learningTrades: [], eventsToday: [], accountKey: null }));
      previousOpenPositionSignatureRef.current = openPositionSignature;
      return;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 120_000);
    return () => clearInterval(timer);
  }, [ws, isConnected, accountId, refresh]);

  // A position opening/closing is a useful event trigger: refresh the journal
  // immediately when the set of open contract IDs changes, without polling on
  // every tick (which would exhaust the API request budget).
  useEffect(() => {
    const previous = previousOpenPositionSignatureRef.current;
    previousOpenPositionSignatureRef.current = openPositionSignature;
    if (previous && previous !== openPositionSignature && ws && isConnected && accountId) {
      void refresh();
    }
  }, [openPositionSignature, ws, isConnected, accountId, refresh]);

  const predictOutcome = useCallback((context: {
    symbol: string;
    contractType: string;
    amount: number;
    timestamp?: number;
  }) => networkRef.current.predict({
    ...context,
    timestamp: context.timestamp ?? Math.floor(Date.now() / 1000),
  }), []);

  return { ...state, predictOutcome, refresh };
}
