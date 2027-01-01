'use client';

import { useEffect, useRef, useState } from 'react';
import { onStreamFamilyForgotten } from '@deriv/core';
import type { ActiveSymbol, ContractsForResponse, DerivWS, TicksHistoryResponse } from '@deriv/core';
import { PrequentialEngine } from '@/lib/ai/prequential-engine';
import type { PrequentialSnapshot } from '@/lib/ai/prequential-engine';
import { getContractFamilies, getStrategyAdapters, isContinuousSyntheticMarket } from '@/lib/ai/market-coordinator';
import type { ContractFamily, MarketScannerRow, StrategyAdapterDescriptor } from '@/lib/ai/market-coordinator';

export interface MarketScannerState {
  status: 'IDLE' | 'SCANNING' | 'LIVE' | 'ERROR';
  universeCount: number;
  watchedCount: number;
  markets: MarketScannerRow[];
  error: string | null;
  liveCount: number;
  streamWarning: string | null;
}

interface MarketRuntime {
  symbol: ActiveSymbol;
  engine: PrequentialEngine;
  contractTypes: string[];
  families: ContractFamily[];
  adapters: StrategyAdapterDescriptor[];
  ticksSincePersist: number;
  isStreaming: boolean;
  lastTickKey: string | null;
}

const HISTORY_COUNT = 240;
const GENERAL_API_MIN_INTERVAL_MS = 450;
const PERSIST_EVERY_TICKS = 30;
const UI_FLUSH_INTERVAL_MS = 250;
const SYMBOL_PATTERN = /^\w{2,30}$/;

function isContinuousSyntheticSymbol(symbol: ActiveSymbol): boolean {
  return isContinuousSyntheticMarket(
    symbol.market,
    symbol.submarket,
    symbol.subgroup,
    symbol.underlying_symbol,
    symbol.underlying_symbol_type,
    symbol.underlying_symbol_name
  );
}

function isMarketOpenForScanner(symbol: ActiveSymbol): boolean {
  if (symbol.is_trading_suspended === 1) return false;
  // Recognize continuous synthetic indices from the complete active-symbol
  // metadata, including the symbol code and display name. Exchange-hours flags
  // are not authoritative for Volatility 10/25/50/75/100 or other synthetics.
  if (isContinuousSyntheticSymbol(symbol)) return true;
  return symbol.exchange_is_open === 1;
}

function chooseScannerMarkets(symbols: ActiveSymbol[]): ActiveSymbol[] {
  // Keep every non-suspended market in the analytics universe. The coordinator
  // will ignore closed non-synthetic exchanges, while continuous synthetic
  // indices remain eligible independently of the ordinary exchange flag.
  return symbols
    .filter((symbol) => symbol.is_trading_suspended !== 1)
    .sort((left, right) => {
      const openDifference = Number(isMarketOpenForScanner(right)) - Number(isMarketOpenForScanner(left));
      if (openDifference !== 0) return openDifference;
      const syntheticDifference = Number(isContinuousSyntheticSymbol(right)) -
        Number(isContinuousSyntheticSymbol(left));
      if (syntheticDifference !== 0) return syntheticDifference;
      return left.underlying_symbol.localeCompare(right.underlying_symbol);
    });
}

function createGeneralApiPacer(intervalMs: number) {
  let queue: Promise<void> = Promise.resolve();
  let nextAllowedAt = 0;
  let blockedUntil = 0;
  return function sendPaced<T>(request: () => Promise<T>): Promise<T> {
    const task = queue.then(async () => {
      const allowedAt = Math.max(nextAllowedAt, blockedUntil);
      const delay = allowedAt - Date.now();
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      nextAllowedAt = Date.now() + intervalMs;
      try {
        return await request();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/rate.?limit|too many requests|reached the limit|request limit/i.test(message)) {
          blockedUntil = Date.now() + 60_000;
        }
        throw error;
      }
    });
    queue = task.then(() => undefined, () => undefined);
    return task;
  };
}

function rowFromSnapshot(runtime: MarketRuntime, snapshot: PrequentialSnapshot): MarketScannerRow {
  return {
    symbol: runtime.symbol.underlying_symbol,
    name: runtime.symbol.underlying_symbol_name,
    market: runtime.symbol.market,
    submarket: runtime.symbol.submarket,
    pipSize: runtime.symbol.pip_size,
    exchangeIsOpen: isMarketOpenForScanner(runtime.symbol),
    isContinuousSynthetic: isContinuousSyntheticSymbol(runtime.symbol),
    quote: snapshot.quote,
    sampleTicks: snapshot.sampleTicks,
    evaluatedTicks: snapshot.evaluatedTicks,
    directionProbabilityUp: snapshot.directionProbabilityUp,
    directionLabel: snapshot.directionLabel,
    regime: snapshot.regime,
    agents: snapshot.agents,
    signals: snapshot.signals,
    availableContractTypes: runtime.contractTypes,
    availableFamilies: runtime.families,
    adapters: runtime.adapters,
    isStreaming: runtime.isStreaming,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
  onBatch?: (batch: R[]) => void
): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += concurrency) {
    const batch = items.slice(index, index + concurrency);
    const batchResults = await Promise.all(batch.map(mapper));
    results.push(...batchResults);
    onBatch?.(batchResults);
  }
  return results;
}

function getApiErrorCode(error: unknown): string {
  const candidate = error as { code?: unknown } | null;
  return typeof candidate?.code === 'string' ? candidate.code : '';
}

function isAlreadySubscribedError(error: unknown): boolean {
  const code = getApiErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return code === 'AlreadySubscribed' || /already subscribed/i.test(message);
}

function isMarketClosedError(error: unknown): boolean {
  const code = getApiErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return code === 'MarketIsClosed' || /this market is presently closed|market is closed/i.test(message);
}

function waitBriefly(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TickSubscriptionResult {
  subscribedSymbols: Set<string>;
  alreadyOwnedSymbols: Set<string>;
  rejectedSymbols: Array<{ symbol: string; reason: string }>;
  unsubscribe: Array<() => Promise<void>>;
}

/**
 * Subscribe to the scanner universe using Deriv's multi-symbol ticks request.
 * The current New API accepts either one symbol or an array in the ticks field.
 *
 * A grouped request uses one server subscription for many symbols, avoiding
 * one long-lived server subscription per market. If a group is rejected because
 * one symbol is closed or already subscribed elsewhere, split only that group
 * to isolate the affected symbol. A subscription-capacity error is terminal:
 * do not split/retry it, because that would create even more subscriptions.
 */
async function subscribeMarketsGrouped(
  ws: DerivWS,
  symbols: string[],
  handler: (symbol: string, data: Record<string, unknown>) => void
): Promise<TickSubscriptionResult> {
  const result: TickSubscriptionResult = {
    subscribedSymbols: new Set<string>(),
    alreadyOwnedSymbols: new Set<string>(),
    rejectedSymbols: [],
    unsubscribe: [],
  };

  const validSymbols = Array.from(new Set(symbols.filter((symbol) => SYMBOL_PATTERN.test(symbol))));
  for (const symbol of symbols) {
    if (!SYMBOL_PATTERN.test(symbol)) {
      result.rejectedSymbols.push({ symbol, reason: 'Símbolo fora do formato aceito pela Deriv.' });
    }
  }

  let subscriptionLimitReached = false;

  const subscribeGroup = async (group: string[]): Promise<void> => {
    if (group.length === 0 || subscriptionLimitReached) return;

    try {
      const payload = group.length === 1 ? { ticks: group[0] } : { ticks: group };
      const subscription = await ws.subscribe(payload, (data) => {
        const tick = data.tick as { symbol?: string } | undefined;
        if (typeof tick?.symbol === 'string') {
          handler(tick.symbol, data);
        } else if (group.length === 1) {
          // A single-symbol response can omit tick.symbol; the owning
          // subscription still provides an unambiguous routing context.
          handler(group[0], data);
        }
      });

      result.unsubscribe.push(subscription.unsubscribe);
      for (const symbol of group) result.subscribedSymbols.add(symbol);
    } catch (error) {
      if (!ws.isConnected) throw error;

      const code = getApiErrorCode(error);
      const message = error instanceof Error ? error.message : String(error);
      if (/subscription.?limit|too many subscriptions|maximum.{0,24}subscriptions|subscriptions.{0,24}limit/i
        .test(code + " " + message)) {
        subscriptionLimitReached = true;
        for (const symbol of group) {
          result.rejectedSymbols.push({ symbol, reason: message || 'Limite de assinaturas da Deriv atingido.' });
        }
        return;
      }

      // A duplicate or closed symbol can invalidate a multi-symbol request.
      // Split only these symbol-specific failures; never fan out after a
      // subscription-limit response.
      const closed = isMarketClosedError(error);
      const duplicate = isAlreadySubscribedError(error);
      if (group.length > 1 && (closed || duplicate)) {
        const middle = Math.ceil(group.length / 2);
        await subscribeGroup(group.slice(0, middle));
        if (!subscriptionLimitReached) {
          await waitBriefly(75);
          await subscribeGroup(group.slice(middle));
        }
        return;
      }

      if (duplicate && group.length === 1) {
        result.alreadyOwnedSymbols.add(group[0]);
        return;
      }

      for (const symbol of group) {
        result.rejectedSymbols.push({
          symbol,
          reason: message || 'A Deriv rejeitou o fluxo de ticks deste mercado.',
        });
      }
    }
  };

  await subscribeGroup(validSymbols);
  return result;
}

export function useMarketScanner(
  ws: DerivWS | null,
  isConnected: boolean,
  sharedSymbol: string | null = null
): MarketScannerState {
  // The scanner owns one reference to every eligible symbol stream. DerivWS
  // multiplexes identical subscriptions with the chart, so chart navigation
  // must not tear down and rebuild the full multi-market stream set.
  const [state, setState] = useState<MarketScannerState>({
    status: 'IDLE',
    universeCount: 0,
    watchedCount: 0,
    markets: [],
    error: null,
    liveCount: 0,
    streamWarning: null,
  });


  const sharedSymbolRef = useRef<string | null>(sharedSymbol);
  const rebindStreamsRef = useRef<((familyWasForgotten?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    const previous = sharedSymbolRef.current;
    sharedSymbolRef.current = sharedSymbol;
    if (previous !== sharedSymbol) {
      void rebindStreamsRef.current?.(false).catch((error) => {
        setState((current) => ({
          ...current,
          status: 'ERROR',
          error: error instanceof Error ? error.message : 'Falha ao atualizar os fluxos após mudar o ativo do gráfico.',
          liveCount: 0,
        }));
      });
    }
  }, [sharedSymbol]);

  useEffect(() => {
    if (!ws || !isConnected) {
      setState((current) => ({ ...current, status: 'IDLE', markets: [], watchedCount: 0, liveCount: 0, streamWarning: null }));
      return;
    }

    let disposed = false;
    let unsubscribers: Array<() => Promise<void>> = [];
    let removeGlobalTickHandler: (() => void) | null = null;
    let activeRuntimes: MarketRuntime[] = [];
    let stopFamilyListener: (() => void) | null = null;
    let streamRevision = 0;
    let streamQueue: Promise<void> = Promise.resolve();
    let uiFlushTimer: ReturnType<typeof setTimeout> | null = null;
    const pendingRows = new Map<string, MarketScannerRow>();
    const flushPendingRows = () => {
      uiFlushTimer = null;
      if (disposed || pendingRows.size === 0) return;
      const updatedRows = Array.from(pendingRows.values());
      pendingRows.clear();
      setState((current) => {
        const rowMap = new Map(current.markets.map((row) => [row.symbol, row]));
        for (const row of updatedRows) rowMap.set(row.symbol, row);
        return { ...current, markets: Array.from(rowMap.values()) };
      });
    };
    setState((current) => ({ ...current, status: 'SCANNING', error: null, liveCount: 0, streamWarning: null }));

    async function startScanner() {
      try {
        const symbolsResponse = await ws!.send<{ active_symbols?: ActiveSymbol[] }>({
          active_symbols: 'full',
        });
        if (disposed) return;

        const returnedSymbols = symbolsResponse.active_symbols ?? [];
        const eligibleSymbols = returnedSymbols.filter(
          (symbol) => symbol.is_trading_suspended !== 1
        );
        const selected = chooseScannerMarkets(eligibleSymbols);

        if (selected.length === 0) {
          setState({
            status: 'ERROR',
            universeCount: returnedSymbols.length,
            watchedCount: 0,
            markets: [],
            error: 'A API não retornou mercados elegíveis para monitoramento.',
            liveCount: 0,
            streamWarning: null,
          });
          return;
        }

        // Display the complete universe immediately while historical ticks and
        // contract metadata warm up in paced batches. Two recent-data requests
        // per symbol are serialized through the general market-data budget.
        setState({
          status: 'SCANNING',
          universeCount: returnedSymbols.length,
          watchedCount: selected.length,
          markets: [],
          error: null,
          liveCount: 0,
          streamWarning: null,
        });
        const sendPaced = createGeneralApiPacer(GENERAL_API_MIN_INTERVAL_MS);
        const requestPaced = <T,>(request: () => Promise<T>): Promise<T> =>
          sendPaced(() => disposed ? Promise.reject(new Error('Scanner desmontado.')) : request());
        const safePaced = <T,>(request: () => Promise<T>): Promise<T | null> =>
          requestPaced(request).catch((error) => {
            if (disposed) throw error;
            return null;
          });
        const preparedRows: MarketScannerRow[] = [];
        const runtimes = await mapWithConcurrency(selected, 6, async (symbol) => {
          if (disposed) throw new Error('Scanner desmontado.');
          const contractRequest = isMarketOpenForScanner(symbol)
            ? safePaced(() => ws!.send<ContractsForResponse>({ contracts_for: symbol.underlying_symbol }))
            : Promise.resolve(null);
          const historyRequest = safePaced(() => ws!.send<TicksHistoryResponse>({
            ticks_history: symbol.underlying_symbol,
            count: HISTORY_COUNT,
            end: 'latest',
            style: 'ticks',
          }));
          const [contractResponse, historyResponse] = await Promise.all([
            contractRequest,
            historyRequest,
          ]);
          if (disposed) throw new Error('Scanner desmontado.');

          const contractTypes = (contractResponse?.contracts_for?.available ?? []).map(
            (contract) => contract.contract_type
          );
          const engine = new PrequentialEngine(symbol.pip_size);
          let restored = false;
          try {
            const saved = window.localStorage.getItem(`bot-interno:prequential:v1:${symbol.underlying_symbol}`);
            if (saved) restored = engine.restoreState(saved);
          } catch {
            // Storage is optional; historical market data remains sufficient to seed.
          }
          const runtime: MarketRuntime = {
            symbol,
            engine,
            contractTypes,
            families: getContractFamilies(contractTypes),
            adapters: getStrategyAdapters(contractTypes),
            ticksSincePersist: 0,
            isStreaming: false,
            lastTickKey: null,
          };
          const prices = historyResponse?.history?.prices ?? [];
          // Do not immediately overwrite a successfully restored online model.
          // If storage is absent/invalid or contains only a partial warm-up,
          // seed it with the chronological historical replay instead.
          const restoredSnapshot = restored ? runtime.engine.getSnapshot() : null;
          const snapshot = restoredSnapshot &&
            restoredSnapshot.sampleTicks >= 30 &&
            restoredSnapshot.evaluatedTicks >= 30
            ? restoredSnapshot
            : runtime.engine.prime(prices, symbol.pip_size);
          return { runtime, row: rowFromSnapshot(runtime, snapshot) };
        }, (batch) => {
          preparedRows.push(...batch.map((item) => item.row));
          if (disposed) return;
          setState((current) => ({
            ...current,
            status: 'SCANNING',
            universeCount: returnedSymbols.length,
            watchedCount: selected.length,
            markets: [...preparedRows],
            error: null,
          }));
        });

        if (disposed) return;
        activeRuntimes = runtimes.map(({ runtime }) => runtime);
        const engineMap = new Map<string, MarketRuntime>();
        for (const runtime of activeRuntimes) {
          engineMap.set(runtime.symbol.underlying_symbol, runtime);
        }
        setState({
          status: 'SCANNING',
          universeCount: returnedSymbols.length,
          watchedCount: runtimes.length,
          markets: runtimes.map(({ row }) => row),
          error: null,
          liveCount: 0,
          streamWarning: null,
        });

        // The same frame can arrive through the global listener and the
        // symbol-scoped subscription callback. Deduplicate by symbol + tick key.
        // The scoped callback supplies the symbol when Deriv omits tick.symbol.
        const liveSymbolSet = new Set<string>();
        const processTick = (fallbackSymbol: string | null, data: Record<string, unknown>) => {
          const tick = data.tick as
            | { symbol?: string; id?: string; quote?: number; pip_size?: number; epoch?: number }
            | undefined;
          const symbol = typeof tick?.symbol === 'string' ? tick.symbol : fallbackSymbol;
          if (disposed || !symbol || !tick || typeof tick.quote !== 'number') return;
          const runtime = engineMap.get(symbol);
          if (!runtime) return;

          const tickKey = tick.id ?? `${tick.epoch ?? 'no-epoch'}:${tick.quote}`;
          if (runtime.lastTickKey === tickKey) return;
          runtime.lastTickKey = tickKey;

          if (!runtime.isStreaming) {
            runtime.isStreaming = true;
            liveSymbolSet.add(symbol);
            setState((current) => ({ ...current, liveCount: liveSymbolSet.size }));
          }
          const snapshot = runtime.engine.observe(
            tick.quote,
            typeof tick.pip_size === 'number' ? tick.pip_size : runtime.symbol.pip_size
          );
          const nextRow = rowFromSnapshot(runtime, snapshot);
          runtime.ticksSincePersist += 1;
          if (runtime.ticksSincePersist >= PERSIST_EVERY_TICKS) {
            try {
              window.localStorage.setItem(
                `bot-interno:prequential:v1:${runtime.symbol.underlying_symbol}`,
                runtime.engine.exportState()
              );
            } catch {
              // Storage is optional; the live scanner continues in memory.
            }
            runtime.ticksSincePersist = 0;
          }
          pendingRows.set(nextRow.symbol, nextRow);
          if (uiFlushTimer === null) {
            uiFlushTimer = setTimeout(flushPendingRows, UI_FLUSH_INTERVAL_MS);
          }
        };

        const tickHandler = (data: Record<string, unknown>) => {
          const tick = data.tick as { symbol?: string } | undefined;
          // Only the server-provided symbol is safe in a connection-wide
          // listener. Symbol-less frames are routed by the per-subscription
          // callback, which has an unambiguous symbol context.
          if (typeof tick?.symbol === 'string') processTick(tick.symbol, data);
        };

        removeGlobalTickHandler = ws!.onMessage(tickHandler);

        const rebindScannerStreams = (familyWasForgotten = false): Promise<void> => {
          const revision = ++streamRevision;
          if (familyWasForgotten) {
            // forget_all already removed these server-side subscriptions. Do not
            // send stale forget requests for IDs that no longer exist.
            unsubscribers = [];
          }

          const task = streamQueue.then(async () => {
            if (disposed || revision !== streamRevision) return;

            if (!familyWasForgotten && unsubscribers.length > 0) {
              const previousSubscriptions = unsubscribers;
              unsubscribers = [];
              await Promise.allSettled(previousSubscriptions.map((unsubscribe) => unsubscribe()));
            }
            if (disposed || revision !== streamRevision) return;

            for (const runtime of activeRuntimes) runtime.isStreaming = false;
            liveSymbolSet.clear();
            setState((current) => ({ ...current, status: 'SCANNING', liveCount: 0, streamWarning: null }));

            const symbolsForStreaming = activeRuntimes
              .filter((runtime) => isMarketOpenForScanner(runtime.symbol))
              .map((runtime) => runtime.symbol.underlying_symbol)
              // useTicks already owns the currently selected chart symbol.
              // Excluding it avoids a duplicate subscription on the same socket;
              // the connection-wide listener above still routes its live ticks.
              .filter((symbol) => symbol !== sharedSymbolRef.current);
            const subscriptions = await subscribeMarketsGrouped(
              ws!,
              symbolsForStreaming,
              (symbol, data) => processTick(symbol, data)
            );

            if (disposed || revision !== streamRevision) {
              await Promise.allSettled(subscriptions.unsubscribe.map((unsubscribe) => unsubscribe()));
              return;
            }

            unsubscribers = subscriptions.unsubscribe;
            const rejected = subscriptions.rejectedSymbols;
            const streamWarning = rejected.length > 0
              ? `${liveSymbolSet.size}/${activeRuntimes.length} mercados já entregaram ticks ao vivo. ${rejected.length} símbolo(s) rejeitados: ${rejected.slice(0, 5).map((item) => `${item.symbol} (${item.reason})`).join('; ')}.`
              : subscriptions.alreadyOwnedSymbols.size > 0
                ? `${subscriptions.alreadyOwnedSymbols.size} fluxo(s) já pertencem a outro componente; o scanner acompanha esses ticks pela conexão compartilhada.`
                : liveSymbolSet.size === 0
                  ? 'Assinaturas aceitas; aguardando o primeiro tick de cada mercado. Isso não significa que os índices sintéticos estejam fechados.'
                  : null;

            // LIVE means subscription setup has completed, not that every market
            // has emitted its first tick. liveCount increases only after a real tick.
            if (symbolsForStreaming.length === 0) {
              throw new Error('Nenhum mercado aberto elegível para assinatura no scanner.');
            }
            setState((current) => ({
              ...current,
              status: 'LIVE',
              liveCount: liveSymbolSet.size,
              streamWarning,
              markets: activeRuntimes.map((runtime) => rowFromSnapshot(runtime, runtime.engine.getSnapshot())),
              error: null,
            }));
          });
          streamQueue = task.catch(() => undefined);
          return task;
        };

        rebindStreamsRef.current = rebindScannerStreams;
        const streamOwner = {};
        stopFamilyListener = onStreamFamilyForgotten(streamOwner, (event) => {
          if (event.socket !== ws || event.family !== 'ticks' || disposed) return;
          // useTicks may recover a duplicate by clearing the entire tick family.
          // Rebuild every scanner subscription so the selected chart symbol does
          // not become the only market still receiving live data.
          void rebindScannerStreams(true).catch((error) => {
            if (disposed) return;
            setState((current) => ({
              ...current,
              status: 'ERROR',
              error: error instanceof Error ? error.message : 'Falha ao recuperar os fluxos multiativos.',
              liveCount: 0,
            }));
          });
        });

        await rebindScannerStreams(false);
      } catch (error) {
        if (removeGlobalTickHandler) {
          removeGlobalTickHandler();
          removeGlobalTickHandler = null;
        }
        if (stopFamilyListener) {
          stopFamilyListener();
          stopFamilyListener = null;
        }
        if (disposed) return;
        setState((current) => ({
          ...current,
          status: 'ERROR',
          error: error instanceof Error ? error.message : 'Falha ao iniciar o scanner de mercados.',
          liveCount: 0,
          streamWarning: null,
        }));
      }
    }

    void startScanner();
    return () => {
      disposed = true;
      rebindStreamsRef.current = null;
      streamRevision += 1;
      if (stopFamilyListener) stopFamilyListener();
      if (uiFlushTimer !== null) clearTimeout(uiFlushTimer);
      pendingRows.clear();
      for (const runtime of activeRuntimes) {
        try {
          window.localStorage.setItem(
            `bot-interno:prequential:v1:${runtime.symbol.underlying_symbol}`,
            runtime.engine.exportState()
          );
        } catch {
          // Storage is optional; no scanner teardown should fail because of it.
        }
      }
      if (unsubscribers.length > 0) {
        void Promise.allSettled(unsubscribers.map((unsubscribe) => unsubscribe()));
      }
      if (removeGlobalTickHandler) removeGlobalTickHandler();
    };
  }, [ws, isConnected]);

  return state;
}
