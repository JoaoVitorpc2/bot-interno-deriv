'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { buildBuyRequest, buildProposalRequest as buildDerivProposalRequest, isDemoAccountType, isDerivApiError } from '@deriv/core';
import type { DerivAccount, DerivWS } from '@deriv/core';
import type { DailyTradingJournalResult } from '@/hooks/use-daily-trading-journal';
import type { MarketCoordinatorDecision } from '@/lib/ai/market-coordinator';
import { isDurationOfferError, resolveContractDuration } from '@/lib/ai/contract-duration';
import type { ContractsForResponse } from '@deriv/core';
import type { OpenPosition } from '@/hooks/use-open-positions';
import { calculateMartingaleRecoveryStake, MARTINGALE_MAX_RECOVERY_STEPS } from '@/lib/ai/martingale';
import { buildMarketSellRequest, findClosedContractResult, isTerminalContractUpdate, nextProfitTableOffset, parseContractMoney, PROFIT_TABLE_PAGE_SIZE, shouldSellAfterOneTick } from '@/lib/ai/contract-lifecycle';
import { sendAccountHistoryRequest } from '@/lib/ai/profit-table-budget';
import type { ContractLifecycleUpdate } from '@/lib/ai/contract-lifecycle';

interface ProposalReply {
  proposal?: {
    id: string;
    ask_price: number;
    payout: number;
    validation_params?: { stake?: { min?: string; max?: string } };
  };
}

interface BuyReply {
  buy?: {
    contract_id: number;
    buy_price: number;
    purchase_time: number;
  };
}

interface SellAfterTickReply {
  sell?: {
    contract_id: number | string;
    sold_for: number | string;
  };
}

interface ProfitTableReply {
  profit_table?: {
    transactions?: Array<{
      contract_id: number | string | null;
      buy_price: number | string | null;
      sell_price: number | string | null;
      sell_time: number | string | null;
    }>;
  };
}

export interface BotOperation {
  contractId: number;
  symbol: string;
  contractType: string;
  stake: number;
  currency: string;
  purchaseTime: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'CLOSED';
  profit: number | null;
  sellPrice: number | null;
  sellTime: number | null;
  martingaleEnabledAtEntry: boolean;
  martingaleStep: number;
  recoveryDebtBefore: number;
  targetProfit: number;
  /** Prevents duplicate automatic sell requests across rerenders and reloads. */
  autoSellAfterOneTickRequested?: boolean;
}

interface PersistedExecutionState {
  version: 1;
  dayKey: string;
  lastAttemptAt: number;
  lastCandidateKey: string;
  /** Last candidate whose buy was confirmed by Deriv. */
  lastSuccessfulCandidateKey?: string;
  pendingBuy: boolean;
  successfulTradesToday: number;
  lastPurchase: { contractId: number; buyPrice: number; at: number } | null;
  operations?: BotOperation[];
  martingaleEnabled?: boolean;
  recoveryDebt?: number;
  recoveryStep?: number;
  seriesStakeExposure?: number;
}

export interface DemoAutoExecutionState {
  enabled: boolean;
  busy: boolean;
  status: 'OFF' | 'BLOCKED' | 'READY' | 'BUYING' | 'PURCHASED' | 'ERROR';
  message: string;
  lastPurchase: { contractId: number; buyPrice: number; at: number } | null;
  operations: BotOperation[];
  martingaleEnabled: boolean;
  recoveryDebt: number;
  recoveryStep: number;
  setEnabled: (enabled: boolean) => void;
  setMartingaleEnabled: (enabled: boolean) => void;
  recordExternalSettlement: (contractId: number, profit: number, sellTime?: number, sellPrice?: number) => void;
}

const SUPPORTED_AUTOMATIC_TYPES = new Set([
  'CALL',
  'PUT',
  'DIGITEVEN',
  'DIGITODD',
  'DIGITOVER',
  'DIGITUNDER',
  'DIGITMATCH',
  'DIGITDIFF',
]);
// API pacing only: this does not delay the first entry after activation.
const MIN_TRADE_INTERVAL_MS = 5_000;
/** Fixed automatic-entry stake; always sent as a two-decimal monetary amount. */
const AUTO_STAKE_AMOUNT = 0.35;

function localDayKey(): string {
  return new Date().toDateString();
}

function accountStorageKey(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function executionStorageKey(accountId: string): string {
  return `bot-interno:auto-execution:v1:${accountStorageKey(accountId)}`;
}

function defaultPersistedState(dayKey = localDayKey()): PersistedExecutionState {
  return {
    version: 1,
    dayKey,
    lastAttemptAt: 0,
    lastCandidateKey: '',
    lastSuccessfulCandidateKey: '',
    pendingBuy: false,
    successfulTradesToday: 0,
    lastPurchase: null,
    operations: [],
    martingaleEnabled: false,
    recoveryDebt: 0,
    recoveryStep: 0,
    seriesStakeExposure: 0,
  };
}

function readPersistedState(key: string): PersistedExecutionState | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedExecutionState>;
    if (
      parsed.version !== 1 ||
      typeof parsed.dayKey !== 'string' ||
      typeof parsed.lastAttemptAt !== 'number' ||
      !Number.isFinite(parsed.lastAttemptAt) ||
      typeof parsed.lastCandidateKey !== 'string' ||
      (parsed.lastSuccessfulCandidateKey !== undefined && typeof parsed.lastSuccessfulCandidateKey !== 'string') ||
      typeof parsed.pendingBuy !== 'boolean' ||
      typeof parsed.successfulTradesToday !== 'number' ||
      !Number.isInteger(parsed.successfulTradesToday) ||
      parsed.successfulTradesToday < 0
    ) return null;

    const purchase = parsed.lastPurchase;
    const lastPurchase = purchase &&
      Number.isFinite(purchase.contractId) &&
      Number.isFinite(purchase.buyPrice) &&
      Number.isFinite(purchase.at)
      ? { contractId: purchase.contractId, buyPrice: purchase.buyPrice, at: purchase.at }
      : null;

    const operations = Array.isArray(parsed.operations)
      ? parsed.operations.filter((operation) =>
          operation &&
          Number.isFinite(operation.contractId) &&
          typeof operation.symbol === 'string' &&
          typeof operation.contractType === 'string' &&
          Number.isFinite(operation.stake) &&
          typeof operation.currency === 'string' &&
          Number.isFinite(operation.purchaseTime) &&
          ['OPEN', 'WON', 'LOST', 'CLOSED'].includes(operation.status) &&
          (operation.profit === null || Number.isFinite(operation.profit)) &&
          (operation.sellPrice === null || Number.isFinite(operation.sellPrice)) &&
          (operation.sellTime === null || Number.isFinite(operation.sellTime)) &&
          typeof operation.martingaleEnabledAtEntry === 'boolean' &&
          Number.isInteger(operation.martingaleStep) &&
          Number.isFinite(operation.recoveryDebtBefore) &&
          Number.isFinite(operation.targetProfit) &&
          (operation.autoSellAfterOneTickRequested === undefined ||
            typeof operation.autoSellAfterOneTickRequested === 'boolean')
        ).slice(0, 250) as BotOperation[]
      : [];

    return {
      version: 1,
      dayKey: parsed.dayKey,
      lastAttemptAt: parsed.lastAttemptAt as number,
      lastCandidateKey: parsed.lastCandidateKey,
      lastSuccessfulCandidateKey: typeof parsed.lastSuccessfulCandidateKey === 'string' ? parsed.lastSuccessfulCandidateKey : '',
      pendingBuy: parsed.pendingBuy,
      successfulTradesToday: parsed.successfulTradesToday as number,
      lastPurchase,
      operations,
      martingaleEnabled: parsed.martingaleEnabled === true,
      recoveryDebt: typeof parsed.recoveryDebt === 'number' && Number.isFinite(parsed.recoveryDebt) && parsed.recoveryDebt > 0 ? parsed.recoveryDebt : 0,
      recoveryStep: typeof parsed.recoveryStep === 'number' && Number.isInteger(parsed.recoveryStep) && parsed.recoveryStep >= 0 ? parsed.recoveryStep : 0,
      seriesStakeExposure: typeof parsed.seriesStakeExposure === 'number' && Number.isFinite(parsed.seriesStakeExposure) && parsed.seriesStakeExposure > 0 ? parsed.seriesStakeExposure : 0,
    };
  } catch {
    return null;
  }
}

function writePersistedState(key: string, state: PersistedExecutionState): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/**
 * Explicit opt-in, demo-account-only continuous execution. There is no daily
 * trade-count cap or five-minute strategy cooldown. A short API-aware pacing
 * interval, unique-signal lock, and pending-buy lock prevent bursts and duplicates.
 * It supports CALL/PUT and Digit contracts only; unsupported families stay in
 * observation mode until their contract-specific payoff models are validated.
 */
export function useDemoAutoExecution(args: {
  ws: DerivWS | null;
  isConnected: boolean;
  account: DerivAccount | null;
  decision: MarketCoordinatorDecision;
  journal: DailyTradingJournalResult;
  openPositions: OpenPosition[];
  /** False until startup has reconciled and liquidated every sellable DEMO position. */
  entryGateOpen?: boolean;
}): DemoAutoExecutionState {
  const { ws, isConnected, account, decision, journal, openPositions, entryGateOpen = true } = args;
  const [enabled, setEnabledState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<DemoAutoExecutionState['status']>('OFF');
  const [message, setMessage] = useState('Execução automática desligada.');
  const [lastPurchase, setLastPurchase] = useState<DemoAutoExecutionState['lastPurchase']>(null);
  const [operations, setOperations] = useState<BotOperation[]>([]);
  const [martingaleEnabled, setMartingaleEnabledState] = useState(false);
  const [recoveryDebt, setRecoveryDebtState] = useState(0);
  const [recoveryStep, setRecoveryStepState] = useState(0);
  const operationsRef = useRef<BotOperation[]>([]);
  const martingaleEnabledRef = useRef(false);
  const recoveryDebtRef = useRef(0);
  const recoveryStepRef = useRef(0);
  const sellRequestsInFlightRef = useRef(new Set<number>());
  const terminalHistoryInFlightRef = useRef(new Set<number>());
  const terminalHistoryAttemptsRef = useRef(new Map<number, number>());
  const terminalHistoryTimersRef = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const seriesStakeExposureRef = useRef(0);

  const lastAttemptAtRef = useRef(0);
  const lastCandidateRef = useRef('');
  const lastSuccessfulCandidateRef = useRef('');
  const enabledRef = useRef(false);
  const busyRef = useRef(false);
  const accountRef = useRef(account);
  const successfulTradesTodayRef = useRef(0);
  const localDayRef = useRef(localDayKey());
  const pendingBuyRef = useRef(false);
  const hydratedStorageKeyRef = useRef<string | null>(null);
  const persistenceReadyRef = useRef(false);
  const previousAccountIdRef = useRef<string | null>(account?.account_id ?? null);

  const storageKey = account?.account_id ? executionStorageKey(account.account_id) : null;
  const openOperationIdsKey = operations
    .filter((operation) => operation.status === 'OPEN')
    .map((operation) => operation.contractId)
    .sort((left, right) => left - right)
    .join(',');

  const persistState = useCallback((overrides: Partial<PersistedExecutionState> = {}) => {
    if (!storageKey) return false;
    const state: PersistedExecutionState = {
      version: 1,
      dayKey: localDayRef.current,
      lastAttemptAt: lastAttemptAtRef.current,
      lastCandidateKey: lastCandidateRef.current,
      lastSuccessfulCandidateKey: lastSuccessfulCandidateRef.current,
      pendingBuy: pendingBuyRef.current,
      successfulTradesToday: successfulTradesTodayRef.current,
      lastPurchase,
      operations: operationsRef.current,
      martingaleEnabled: martingaleEnabledRef.current,
      recoveryDebt: recoveryDebtRef.current,
      recoveryStep: recoveryStepRef.current,
      seriesStakeExposure: seriesStakeExposureRef.current,
      ...overrides,
    };
    return writePersistedState(storageKey, state);
  }, [storageKey, lastPurchase]);

  const settleOperation = useCallback((
    contractId: number,
    profit: number,
    sellTime?: number,
    sellPrice?: number
  ) => {
    if (!Number.isFinite(profit)) return;
    const operation = operationsRef.current.find((item) => item.contractId === contractId && item.status === 'OPEN');
    if (!operation) return;

    const closedAt = Number.isFinite(sellTime) ? sellTime as number : Math.floor(Date.now() / 1000);
    const finalSellPrice = Number.isFinite(sellPrice) ? sellPrice as number : operation.stake + profit;
    const status: BotOperation['status'] = profit > 0.005 ? 'WON' : profit < -0.005 ? 'LOST' : 'CLOSED';
    const updatedOperation: BotOperation = {
      ...operation,
      status,
      profit,
      sellPrice: finalSellPrice,
      sellTime: closedAt,
    };
    const nextOperations = operationsRef.current
      .map((item) => item.contractId === contractId ? updatedOperation : item)
      .slice(0, 250);
    operationsRef.current = nextOperations;
    setOperations(nextOperations);

    let nextDebt = recoveryDebtRef.current;
    let nextStep = recoveryStepRef.current;
    let nextExposure = seriesStakeExposureRef.current;
    if (operation.recoveryDebtBefore > 0) {
      nextDebt = profit > 0
        ? Math.max(0, operation.recoveryDebtBefore - profit)
        : operation.recoveryDebtBefore + Math.abs(profit);
      nextStep = nextDebt <= 0.01 ? 0 : operation.martingaleStep + 1;
    } else if (profit < -0.005 && operation.martingaleEnabledAtEntry) {
      nextDebt = Math.abs(profit) + operation.targetProfit;
      nextStep = 1;
    } else {
      nextDebt = 0;
      nextStep = 0;
    }
    if (nextDebt <= 0.01) {
      nextDebt = 0;
      nextStep = 0;
      nextExposure = 0;
    }
    recoveryDebtRef.current = Number(nextDebt.toFixed(2));
    recoveryStepRef.current = nextStep;
    seriesStakeExposureRef.current = Number(nextExposure.toFixed(2));
    setRecoveryDebtState(recoveryDebtRef.current);
    setRecoveryStepState(nextStep);
    const persisted = persistState({
      operations: nextOperations,
      recoveryDebt: recoveryDebtRef.current,
      recoveryStep: nextStep,
      seriesStakeExposure: seriesStakeExposureRef.current,
    });
    if (!persisted) {
      enabledRef.current = false;
      setEnabledState(false);
      setStatus('BLOCKED');
      setMessage('O resultado foi atualizado na tela, mas não foi possível salvar o histórico e o saldo de recuperação. Novas compras bloqueadas até restabelecer o armazenamento.');
    }
  }, [persistState]);

  const setMartingaleEnabled = useCallback((next: boolean) => {
    if (next && !isDemoAccountType(account?.account_type)) {
      setMessage('Martingale bloqueado: disponível somente em conta DEMO.');
      return;
    }
    if (next && (!storageKey || !persistenceReadyRef.current)) {
      setMessage('Martingale bloqueado: não foi possível confirmar a persistência local das travas.');
      return;
    }
    const previous = martingaleEnabledRef.current;
    martingaleEnabledRef.current = next;
    setMartingaleEnabledState(next);
    if (!persistState({ martingaleEnabled: next })) {
      if (next) {
        martingaleEnabledRef.current = previous;
        setMartingaleEnabledState(previous);
        setMessage('Não foi possível salvar a configuração do Martingale; ele permaneceu desligado.');
      } else {
        // Turning recovery off must remain possible even if storage is full.
        // Disarm the executor as well so no new entry can use stale persisted state.
        enabledRef.current = false;
        setEnabledState(false);
        setStatus('BLOCKED');
        setMessage('Martingale pausado na sessão, mas não foi possível salvar o estado. Executor desarmado; não haverá novas entradas até o armazenamento voltar.');
      }
      return;
    }
    setMessage(next
      ? `Martingale DEMO ativado. Recuperação limitada a ${MARTINGALE_MAX_RECOVERY_STEPS} etapas, com teto de stake e exposição da série.`
      : 'Martingale pausado. O saldo de recuperação pendente foi preservado; novas entradas usarão a stake-base.');
  }, [account?.account_type, storageKey, persistState]);

  // Restore the persisted duplicate/pending-buy lock before arming the executor.
  useEffect(() => {
    if (!storageKey || !account) {
      persistenceReadyRef.current = false;
      hydratedStorageKeyRef.current = null;
      return;
    }
    if (hydratedStorageKeyRef.current === storageKey) return;
    hydratedStorageKeyRef.current = storageKey;
    localDayRef.current = localDayKey();

    const saved = readPersistedState(storageKey);
    const restored = saved?.dayKey === localDayRef.current ? saved : {
      ...defaultPersistedState(),
      // Preserve an ambiguous buy lock even across day rollover; it must be
      // reconciled manually rather than silently cleared at midnight.
      pendingBuy: saved?.pendingBuy ?? false,
      operations: saved?.operations ?? [],
      martingaleEnabled: saved?.martingaleEnabled ?? false,
      recoveryDebt: saved?.recoveryDebt ?? 0,
      recoveryStep: saved?.recoveryStep ?? 0,
      seriesStakeExposure: saved?.seriesStakeExposure ?? 0,
    };
    lastAttemptAtRef.current = restored.lastAttemptAt;
    lastCandidateRef.current = restored.lastCandidateKey;
    const legacyLastPurchaseConfirmsCandidate = !restored.lastSuccessfulCandidateKey &&
      !!restored.lastPurchase && restored.lastAttemptAt > 0 &&
      restored.lastPurchase.at * 1000 >= restored.lastAttemptAt - 15_000;
    lastSuccessfulCandidateRef.current = restored.lastSuccessfulCandidateKey ||
      (legacyLastPurchaseConfirmsCandidate ? restored.lastCandidateKey : '');
    pendingBuyRef.current = restored.pendingBuy;
    successfulTradesTodayRef.current = restored.successfulTradesToday;
    setLastPurchase(restored.lastPurchase);
    operationsRef.current = restored.operations ?? [];
    setOperations(operationsRef.current);
    martingaleEnabledRef.current = restored.martingaleEnabled === true;
    setMartingaleEnabledState(martingaleEnabledRef.current);
    recoveryDebtRef.current = restored.recoveryDebt ?? 0;
    setRecoveryDebtState(recoveryDebtRef.current);
    recoveryStepRef.current = restored.recoveryStep ?? 0;
    setRecoveryStepState(recoveryStepRef.current);
    seriesStakeExposureRef.current = restored.seriesStakeExposure ?? 0;

    persistenceReadyRef.current = writePersistedState(storageKey, restored);
    if (restored.pendingBuy) {
      setStatus('BLOCKED');
      setMessage('Há uma compra anterior sem confirmação após interrupção. O executor ficará bloqueado pelo restante do dia; confira o extrato da Deriv antes de continuar.');
    }
  }, [storageKey, account]);

  useEffect(() => {
    accountRef.current = account;

    const nextAccountId = account?.account_id ?? null;
    const previousAccountId = previousAccountIdRef.current;
    if (previousAccountId && nextAccountId && previousAccountId !== nextAccountId && enabledRef.current) {
      enabledRef.current = false;
      setEnabledState(false);
      setStatus('BLOCKED');
      setMessage('A conta foi alterada. Execução desarmada; confira a conta DEMO antes de ativar novamente.');
    }
    if (nextAccountId) previousAccountIdRef.current = nextAccountId;

    if (!isDemoAccountType(account?.account_type) && enabledRef.current) {
      enabledRef.current = false;
      setEnabledState(false);
      setStatus('BLOCKED');
      setMessage('Conta não é DEMO. Execução automática desarmada sem enviar novas compras.');
    }
    if (!account && enabledRef.current) {
      enabledRef.current = false;
      setEnabledState(false);
      setStatus('BLOCKED');
      setMessage('Conta desconectada. Execução automática desarmada.');
    }
  }, [account]);

  useEffect(() => {
    // Migrate the one previously persisted bot purchase into the operations
    // list if it was still open when this feature version was installed.
    if (lastPurchase && !operationsRef.current.some((item) => item.contractId === lastPurchase.contractId)) {
      const legacyOpen = openPositions.find((position) =>
        position.contract_id === lastPurchase.contractId &&
        !position.is_sold && !position.is_expired && position.status === 'open'
      );
      if (legacyOpen) {
        const migrated: BotOperation = {
          contractId: legacyOpen.contract_id,
          symbol: legacyOpen.underlying_symbol,
          contractType: legacyOpen.contract_type,
          stake: Number(legacyOpen.buy_price),
          currency: legacyOpen.currency,
          purchaseTime: legacyOpen.date_start || lastPurchase.at,
          status: 'OPEN',
          profit: null,
          sellPrice: null,
          sellTime: null,
          martingaleEnabledAtEntry: false,
          martingaleStep: 0,
          recoveryDebtBefore: 0,
          targetProfit: 0,
        };
        const nextOperations = [migrated, ...operationsRef.current].slice(0, 250);
        operationsRef.current = nextOperations;
        setOperations(nextOperations);
        if (!persistState({ operations: nextOperations })) {
          enabledRef.current = false;
          setEnabledState(false);
          setStatus('BLOCKED');
          setMessage('Não foi possível salvar a operação DEMO que já estava aberta antes desta atualização. Novas compras bloqueadas.');
        }
      }
    }

    const reconcileTerminalHistory = async (contractId: number): Promise<boolean> => {
      if (!ws || !isConnected || terminalHistoryInFlightRef.current.has(contractId)) return false;
      terminalHistoryInFlightRef.current.add(contractId);
      try {
        const operation = operationsRef.current.find((item) =>
          item.contractId === contractId && item.status === 'OPEN'
        );
        if (!operation) return true;
        const dateFrom = String(Math.max(0, Math.floor(operation.purchaseTime) - 60));
        const dateTo = String(Math.floor(Date.now() / 1000));
        let offset = 0;
        while (true) {
          const reply = await sendAccountHistoryRequest(() => ws.send<ProfitTableReply>({
            profit_table: 1,
            description: 1,
            date_from: dateFrom,
            date_to: dateTo,
            limit: PROFIT_TABLE_PAGE_SIZE,
            offset,
            sort: 'DESC',
          }));
          const transactions = reply.profit_table?.transactions ?? [];
          const result = findClosedContractResult(transactions, contractId);
          if (result) {
            settleOperation(contractId, result.profit, result.sellTime, result.sellPrice);
            terminalHistoryAttemptsRef.current.delete(contractId);
            return true;
          }
          const nextOffset = nextProfitTableOffset(offset, transactions.length);
          if (nextOffset === null) return false;
          offset = nextOffset;
        }
      } catch {
        return false;
      } finally {
        terminalHistoryInFlightRef.current.delete(contractId);
      }
    };

    const scheduleTerminalHistoryRetry = (contractId: number) => {
      if (terminalHistoryTimersRef.current.has(contractId)) return;
      const attempt = terminalHistoryAttemptsRef.current.get(contractId) ?? 0;
      terminalHistoryAttemptsRef.current.set(contractId, attempt + 1);
      const delay = attempt === 0
        ? 1_000
        : Math.min(2_000 * (2 ** Math.min(attempt, 5)), 60_000);
      const timer = setTimeout(() => {
        terminalHistoryTimersRef.current.delete(contractId);
        void reconcileTerminalHistory(contractId).then((found) => {
          if (!found) scheduleTerminalHistoryRetry(contractId);
        });
      }, delay);
      terminalHistoryTimersRef.current.set(contractId, timer);
    };

    for (const position of openPositions) {
      if (!isTerminalContractUpdate(position)) continue;
      const contractId = Number(position.contract_id);
      const operation = operationsRef.current.find((item) =>
        item.contractId === contractId && item.status === 'OPEN'
      );
      if (!operation) continue;

      const reportedProfit = parseContractMoney(position.profit);
      const buyPrice = parseContractMoney(position.buy_price) ?? operation.stake;
      const reportedSellPrice = parseContractMoney(position.sell_price);
      const derivedProfit = reportedSellPrice !== null && buyPrice !== null
        ? Number((reportedSellPrice - buyPrice).toFixed(8))
        : null;
      const profit = reportedProfit ?? derivedProfit;
      const observedSellTime = Number.isFinite(position.sell_time)
        ? position.sell_time as number
        : undefined;
      const sellPrice = reportedSellPrice ??
        (profit !== null && buyPrice !== null ? buyPrice + profit : null);

      if (profit !== null) {
        settleOperation(
          contractId,
          profit,
          observedSellTime,
          sellPrice ?? undefined
        );
        const timer = terminalHistoryTimersRef.current.get(contractId);
        if (timer) clearTimeout(timer);
        terminalHistoryTimersRef.current.delete(contractId);
        terminalHistoryAttemptsRef.current.delete(contractId);
      } else {
        // A terminal flag without monetary fields still means the contract
        // ended. Fetch its exact ID from closed history immediately and retry
        // with bounded backoff if Deriv has not indexed the settlement yet.
        void reconcileTerminalHistory(contractId).then((found) => {
          if (!found) scheduleTerminalHistoryRetry(contractId);
        });
      }
    }
  }, [openPositions, lastPurchase, persistState, settleOperation, ws, isConnected]);

  useEffect(() => {
    for (const trade of journal.learningTrades) {
      if (trade.status === 'CLOSED' && trade.profit !== null && trade.sellTime !== null) {
        settleOperation(trade.contractId, trade.profit, trade.sellTime, trade.sellPrice ?? undefined);
      }
    }
  }, [journal.learningTrades, settleOperation]);

  // useOpenPositions owns one individual proposal_open_contract stream for every
  // open account position. This hook consumes those updates instead of opening
  // a duplicate subscription for bot-owned trades. One-shot portfolio history
  // reconciliation remains as a fallback for contracts that settled while the
  // page was closed and therefore are absent from the open portfolio.
  useEffect(() => {
    if (
      !ws ||
      !isConnected ||
      !account?.account_id ||
      !isDemoAccountType(account.account_type) ||
      !storageKey ||
      hydratedStorageKeyRef.current !== storageKey ||
      !persistenceReadyRef.current
    ) return;

    const contractIds = Array.from(new Set(
      operationsRef.current
        .filter((operation) => operation.status === 'OPEN')
        .map((operation) => operation.contractId)
        .filter((contractId) => Number.isSafeInteger(contractId) && contractId > 0)
    ));
    if (contractIds.length === 0) return;

    let active = true;
    const settled = new Set<number>();
    const fallbackAttempts = new Map<number, number>();
    const fallbackTimers = new Map<number, ReturnType<typeof setTimeout>>();

    const reconcileFromProfitTable = async (contractId: number): Promise<boolean> => {
      const operation = operationsRef.current.find((item) =>
        item.contractId === contractId && item.status === 'OPEN'
      );
      if (!operation || settled.has(contractId) || !active) return settled.has(contractId);

      try {
        const dateFrom = String(Math.max(0, Math.floor(operation.purchaseTime) - 60));
        const dateTo = String(Math.floor(Date.now() / 1000));
        let offset = 0;
        while (active && !settled.has(contractId)) {
          const reply = await sendAccountHistoryRequest(() => ws.send<ProfitTableReply>({
            profit_table: 1,
            description: 1,
            date_from: dateFrom,
            date_to: dateTo,
            limit: PROFIT_TABLE_PAGE_SIZE,
            offset,
            sort: 'DESC',
          }));
          if (!active || settled.has(contractId)) return settled.has(contractId);

          const transactions = reply.profit_table?.transactions ?? [];
          const result = findClosedContractResult(transactions, contractId);
          if (result) {
            settled.add(contractId);
            settleOperation(contractId, result.profit, result.sellTime, result.sellPrice);
            return true;
          }

          const nextOffset = nextProfitTableOffset(offset, transactions.length);
          if (nextOffset === null) return false;
          offset = nextOffset;
        }
        return settled.has(contractId);
      } catch {
        return false;
      }
    };

    const scheduleProfitTableRetry = (contractId: number, delayMs = 10_000) => {
      if (!active || settled.has(contractId) || fallbackTimers.has(contractId)) return;
      const attempt = fallbackAttempts.get(contractId) ?? 0;
      fallbackAttempts.set(contractId, attempt + 1);
      const delay = attempt === 0
        ? delayMs
        : Math.min(10_000 * (2 ** Math.min(attempt, 3)), 60_000);
      const timer = setTimeout(() => {
        fallbackTimers.delete(contractId);
        void reconcileFromProfitTable(contractId).then((found) => {
          if (!found) scheduleProfitTableRetry(contractId);
        });
      }, delay);
      fallbackTimers.set(contractId, timer);
    };

    const inspectRestoredContract = async (contractId: number) => {
      try {
        const reply = await ws.send<{ proposal_open_contract?: ContractLifecycleUpdate }>({
          proposal_open_contract: 1,
          contract_id: contractId,
        });
        if (!active || settled.has(contractId)) return;
        const update = reply.proposal_open_contract;
        if (update && isTerminalContractUpdate(update)) {
          const profit = parseContractMoney(update.profit);
          if (profit !== null) {
            settled.add(contractId);
            settleOperation(
              contractId,
              profit,
              typeof update.sell_time === 'number' ? update.sell_time : undefined,
              parseContractMoney(update.sell_price) ?? undefined
            );
            return;
          }
          const found = await reconcileFromProfitTable(contractId);
          if (!found) scheduleProfitTableRetry(contractId, 1_000);
          return;
        }

        const expiry = Number(update?.expiry_time ?? update?.date_expiry);
        const retryDelay = Number.isFinite(expiry) && expiry > 0
          ? Math.max(1_500, expiry * 1000 + 3_000 - Date.now())
          : 10_000;
        scheduleProfitTableRetry(contractId, retryDelay);
      } catch {
        const found = await reconcileFromProfitTable(contractId);
        if (!found) scheduleProfitTableRetry(contractId, 1_000);
      }
    };

    for (const contractId of contractIds) void inspectRestoredContract(contractId);

    return () => {
      active = false;
      fallbackTimers.forEach((timer) => clearTimeout(timer));
      fallbackTimers.clear();
    };
  }, [
    ws,
    isConnected,
    account?.account_id,
    account?.account_type,
    storageKey,
    openOperationIdsKey,
    settleOperation,
  ]);

  // Early-exit decisions consume the same per-contract update stream used by
  // the account-wide monitor. The New API has no legacy tick index, so the
  // monitor counts each live update after the initial contract snapshot.
  useEffect(() => {
    if (
      !ws ||
      !isConnected ||
      !account ||
      !isDemoAccountType(account.account_type) ||
      !storageKey ||
      !persistenceReadyRef.current
    ) return;

    for (const position of openPositions) {
      const contractId = Number(position.contract_id);
      if (!Number.isSafeInteger(contractId) || contractId <= 0) continue;
      const operation = operationsRef.current.find((item) =>
        item.contractId === contractId && item.status === 'OPEN'
      );
      if (
        !operation ||
        operation.autoSellAfterOneTickRequested === true ||
        sellRequestsInFlightRef.current.has(contractId) ||
        !shouldSellAfterOneTick(position)
      ) continue;

      const nextOperations = operationsRef.current.map((item) =>
        item.contractId === contractId
          ? { ...item, autoSellAfterOneTickRequested: true }
          : item
      );
      operationsRef.current = nextOperations;
      setOperations(nextOperations);
      if (!persistState({ operations: nextOperations })) {
        enabledRef.current = false;
        setEnabledState(false);
        setStatus('BLOCKED');
        setMessage('O contrato ' + contractId + ' passou de um tick, mas não foi possível gravar a trava de venda única. Executor bloqueado para evitar ordens duplicadas.');
        return;
      }

      sellRequestsInFlightRef.current.add(contractId);
      setMessage('Contrato DEMO ' + contractId + ': primeiro tick pós-entrada confirmado. Solicitando encerramento a mercado.');
      void ws.send<SellAfterTickReply>(buildMarketSellRequest(contractId))
        .then((reply) => {
          const sale = reply.sell;
          if (!sale || Number(sale.contract_id) !== contractId) {
            setMessage('A Deriv não confirmou a venda do contrato ' + contractId + '. O monitor individual continuará acompanhando a liquidação.');
            return;
          }

          const soldFor = parseContractMoney(sale.sold_for);
          if (soldFor !== null) {
            settleOperation(
              contractId,
              Number((soldFor - operation.stake).toFixed(8)),
              Math.floor(Date.now() / 1000),
              soldFor
            );
            setMessage('Contrato DEMO ' + contractId + ' encerrado pela Deriv após o primeiro tick. Resultado registrado.');
            void journal.refresh();
          } else {
            setMessage('A Deriv aceitou o encerramento do contrato ' + contractId + ', mas não retornou o preço final. A reconciliação do histórico atualizará o resultado.');
          }
        })
        .catch(() => {
          // The request may have reached Deriv even if its acknowledgement was
          // lost. The one-shot marker prevents duplicate sales; the individual
          // open-contract stream and profit_table fallback confirm the outcome.
          setMessage('A venda do contrato ' + contractId + ' foi solicitada, mas a confirmação não chegou. Aguardando o monitor individual e o histórico, sem repetir a ordem.');
        })
        .finally(() => {
          sellRequestsInFlightRef.current.delete(contractId);
        });
    }
  }, [
    ws,
    isConnected,
    account,
    storageKey,
    openPositions,
    persistState,
    settleOperation,
    journal.refresh,
  ]);

  const setEnabled = useCallback((next: boolean) => {
    if (next && !isDemoAccountType(account?.account_type)) {
      setEnabledState(false);
      enabledRef.current = false;
      setStatus('BLOCKED');
      setMessage('Bloqueado: a execução automática está disponível somente em conta DEMO.');
      return;
    }
    if (next && (!storageKey || !persistenceReadyRef.current)) {
      setEnabledState(false);
      enabledRef.current = false;
      setStatus('BLOCKED');
      setMessage('Não foi possível restaurar/gravar a trava local de segurança. Execução bloqueada.');
      return;
    }
    if (next && pendingBuyRef.current) {
      setEnabledState(false);
      enabledRef.current = false;
      setStatus('BLOCKED');
      setMessage('Existe uma compra anterior sem confirmação. Confira o extrato da Deriv antes de rearmar o executor.');
      return;
    }
    if (next) {
      // A previous proposal attempt can fail before a buy is sent (stale quote,
      // unavailable duration, transient API issue or payout mismatch). On an
      // explicit user re-arm, allow that same unbought current candidate to be
      // tried immediately again. Never clear the lock for a confirmed buy.
      if (lastCandidateRef.current && lastCandidateRef.current !== lastSuccessfulCandidateRef.current) {
        lastCandidateRef.current = '';
        lastAttemptAtRef.current = 0;
        if (!persistState({ lastCandidateKey: '', lastAttemptAt: 0 })) {
          setEnabledState(false);
          enabledRef.current = false;
          setStatus('BLOCKED');
          setMessage('Não foi possível persistir a nova tentativa DEMO. Execução bloqueada.');
          return;
        }
      }
    }
    setEnabledState(next);
    enabledRef.current = next;
    if (next) {
      setStatus('READY');
      setMessage('DEMO ativado. Tentando agora o candidato prequential já selecionado; se a proposta for válida, a compra DEMO será enviada uma vez.');
    } else {
      setStatus('OFF');
      setMessage('Execução automática desligada.');
    }
  }, [account?.account_type, storageKey, persistState]);

  useEffect(() => {
    if (!enabled || !enabledRef.current || busyRef.current) return;

    if (pendingBuyRef.current) {
      setStatus('BLOCKED');
      setMessage('Compra anterior sem confirmação. Executor travado para evitar duplicidade.');
      return;
    }
    if (!isDemoAccountType(account?.account_type)) {
      setStatus('BLOCKED');
      setMessage('Conta real detectada. Nenhuma compra automática será enviada.');
      setEnabledState(false);
      enabledRef.current = false;
      return;
    }
    if (!ws || !isConnected || !account || !account.currency) {
      setStatus('BLOCKED');
      setMessage('Aguardando conexão autenticada e conta DEMO.');
      return;
    }
    if (!entryGateOpen) {
      setStatus('BLOCKED');
      setMessage('Conferindo e encerrando os contratos já abertos da conta DEMO antes de liberar novas entradas.');
      return;
    }
    const openBotOperation = operationsRef.current.find((operation) => operation.status === 'OPEN');
    if (openBotOperation) {
      setStatus('READY');
      setMessage(`Monitorando o contrato DEMO ${openBotOperation.contractId} em tempo real. Após um tick posterior à entrada, o bot solicitará venda a mercado se a Deriv permitir; a próxima entrada aguarda a confirmação do fechamento.`);
      return;
    }
    if (decision.status !== 'CANDIDATE' || !decision.symbol || !decision.contractType ||
      decision.probability === null || !Number.isFinite(decision.probability) ||
      decision.probability < 0 || decision.probability > 1) {
      setStatus('READY');
      setMessage(decision.reason || 'Ainda não há um candidato prequential elegível. O scanner continua observando.');
      return;
    }

    const candidateSymbol = decision.symbol;
    const candidateContractType = decision.contractType;
    const signalProbability = decision.probability;
    if (!SUPPORTED_AUTOMATIC_TYPES.has(candidateContractType)) {
      setStatus('BLOCKED');
      setMessage(`O contrato ${candidateContractType} ainda não tem adaptador de compra validado.`);
      return;
    }
    const todayKey = localDayKey();
    if (localDayRef.current !== todayKey) {
      localDayRef.current = todayKey;
      successfulTradesTodayRef.current = 0;
      lastCandidateRef.current = '';
      lastAttemptAtRef.current = 0;
      pendingBuyRef.current = false;
      if (!persistState({ lastAttemptAt: 0, lastCandidateKey: '', pendingBuy: false, successfulTradesToday: 0 })) {
        setStatus('BLOCKED');
        setMessage('Não foi possível atualizar a trava diária persistente. Compras bloqueadas.');
        return;
      }
    }

    const balance = Number(account.balance);
    if (!Number.isFinite(balance) || balance <= 0) {
      setStatus('BLOCKED');
      setMessage('Saldo DEMO inválido; nenhuma compra será enviada.');
      return;
    }

    // The base stake remains fixed. Recovery stakes are calculated only after a
    // fresh base-stake quote and are bounded by the recovery helper's hard caps.
    const baseAmount = Number(AUTO_STAKE_AMOUNT.toFixed(2));
    if (balance < baseAmount) {
      setStatus('BLOCKED');
      setMessage(`Saldo DEMO insuficiente para a stake fixa de ${baseAmount.toFixed(2)} ${account.currency}.`);
      return;
    }
    const neuralProbability = journal.predictOutcome({
      symbol: candidateSymbol,
      contractType: candidateContractType,
      amount: baseAmount,
      timestamp: Math.floor(Date.now() / 1000),
    });
    const candidateKey = `${candidateSymbol}:${candidateContractType}:${decision.barrier ?? ''}:${decision.evaluated}:${signalProbability.toFixed(5)}`;
    const now = Date.now();
    if (candidateKey === lastCandidateRef.current) {
      setStatus('READY');
      setMessage(lastSuccessfulCandidateRef.current === candidateKey
        ? 'Este sinal já gerou uma compra DEMO confirmada. Aguardando um novo sinal para não duplicar a entrada.'
        : 'Este sinal já teve uma tentativa sem compra confirmada. Pause e ative novamente para tentar o candidato atual de imediato.');
      return;
    }
    if (now - lastAttemptAtRef.current < MIN_TRADE_INTERVAL_MS) {
      setStatus('READY');
      setMessage('Sinal detectado. Aguardando o intervalo técnico mínimo entre propostas para respeitar os limites da API Deriv.');
      return;
    }

    // Persist the candidate before starting any API request. This avoids a page
    // reload turning the same still-live signal into a second purchase attempt.
    lastCandidateRef.current = candidateKey;
    lastAttemptAtRef.current = now;
    if (!persistState()) {
      setStatus('BLOCKED');
      setMessage('Não foi possível gravar o bloqueio contra tentativas duplicadas. Compra cancelada.');
      return;
    }

    const execute = async () => {
      let buyRequestSent = false;
      busyRef.current = true;
      setBusy(true);
      setStatus('BUYING');
      setMessage('Solicitando uma proposta atualizada à Deriv…');
      try {
        // The allowed duration is specific to the (symbol, contract_type) pair.
        // Fetch it immediately before requesting a proposal; never hardcode 1t.
        const loadAllowedDuration = async () => {
          const contractsReply = await ws.send<ContractsForResponse>({
            contracts_for: candidateSymbol,
          });
          const contract = contractsReply.contracts_for?.available?.find(
            (item) => item.contract_type === candidateContractType
          );
          if (!contract) {
            throw new Error(
              `A Deriv não oferece ${candidateContractType} para ${candidateSymbol} nesta conta. Nenhuma compra foi enviada.`
            );
          }
          return resolveContractDuration(contract);
        };

        const buildProposalRequest = (
          duration: ReturnType<typeof resolveContractDuration>,
          proposalAmount: number
        ) => buildDerivProposalRequest({
            contractType: candidateContractType,
            symbol: candidateSymbol,
            amount: proposalAmount,
            duration: duration.duration,
            durationUnit: duration.durationUnit,
            basis: 'stake',
            currency: account.currency,
            ...(decision.barrier !== undefined &&
              ['DIGITOVER', 'DIGITUNDER', 'DIGITMATCH', 'DIGITDIFF'].includes(candidateContractType)
              ? { barrier: decision.barrier }
              : {}),
          }, {
            source: 'bot-interno-ai',
            mode: 'demo',
            coordinator: true,
            neural_probability: neuralProbability,
            duration_source: duration.source,
            duration_min: duration.minLabel,
            duration_max: duration.maxLabel,
          });

        let allowedDuration = await loadAllowedDuration();
        let proposalReply: ProposalReply;
        try {
          setMessage(
            `Duração validada pela Deriv: ${allowedDuration.minLabel} a ${allowedDuration.maxLabel}. Solicitando proposta…`
          );
          proposalReply = await ws.send<ProposalReply>(buildProposalRequest(allowedDuration, baseAmount));
        } catch (proposalError) {
          // A stale contract catalogue may race a market/session change. Refresh
          // once and retry proposal only (never retry a buy automatically).
          if (!isDurationOfferError(proposalError)) throw proposalError;
          const refreshedDuration = await loadAllowedDuration();
          if (
            refreshedDuration.duration === allowedDuration.duration &&
            refreshedDuration.durationUnit === allowedDuration.durationUnit
          ) {
            throw new Error(
              `A Deriv recusou a duração ${allowedDuration.minLabel}, embora contracts_for ainda informe ${refreshedDuration.minLabel}–${refreshedDuration.maxLabel} para ${candidateSymbol}/${candidateContractType}. Nenhuma compra foi enviada; atualize a conexão e confira a disponibilidade desse contrato.`
            );
          }
          allowedDuration = refreshedDuration;
          setMessage(
            `A Deriv atualizou os limites. Nova proposta com duração ${allowedDuration.minLabel}…`
          );
          proposalReply = await ws.send<ProposalReply>(buildProposalRequest(allowedDuration, baseAmount));
        }
        let proposal = proposalReply.proposal;
        if (!proposal || !proposal.id || !Number.isFinite(proposal.ask_price) || !Number.isFinite(proposal.payout) || proposal.payout <= 0) {
          throw new Error('A Deriv não retornou uma proposta válida.');
        }
        const recoveryDebtBefore = recoveryDebtRef.current;
        const recoveryStepForTrade = recoveryStepRef.current;
        const martingaleAtEntry = martingaleEnabledRef.current;
        let amount = baseAmount;
        if (martingaleAtEntry && recoveryDebtBefore <= 0 && proposal.payout <= proposal.ask_price) {
          throw new Error('O Martingale exige uma proposta com lucro potencial positivo para iniciar a série. Nenhuma compra foi enviada.');
        }
        if (martingaleAtEntry && recoveryDebtBefore > 0) {
          const profitRatio = (proposal.payout - proposal.ask_price) / proposal.ask_price;
          const recoveryQuote = calculateMartingaleRecoveryStake({
            recoveryDebt: recoveryDebtBefore,
            profitRatio,
            baseStake: baseAmount,
            accountBalance: balance,
            seriesStakeExposure: seriesStakeExposureRef.current,
            recoveryStep: recoveryStepForTrade,
          });
          if (recoveryQuote.stake === null) {
            throw new Error(recoveryQuote.reason ?? 'A recuperação excede os limites de risco configurados.');
          }
          amount = recoveryQuote.stake;
          if (amount > baseAmount + 0.001) {
            setMessage(`Martingale DEMO: validando stake de recuperação de ${amount.toFixed(2)} ${account.currency}…`);
            const recoveryReply = await ws.send<ProposalReply>(buildProposalRequest(allowedDuration, amount));
            proposal = recoveryReply.proposal;
            if (!proposal || !proposal.id || !Number.isFinite(proposal.ask_price) || !Number.isFinite(proposal.payout) || proposal.payout <= 0) {
              throw new Error('A Deriv não retornou uma proposta válida para a stake de recuperação. Nenhuma compra foi enviada.');
            }
          }
          const quotedRecoveryProfit = proposal.payout - proposal.ask_price;
          if (quotedRecoveryProfit + 0.01 < recoveryDebtBefore) {
            throw new Error('A proposta atual não cobre a perda acumulada e a meta de recuperação. Nenhuma compra foi enviada.');
          }
        }
        const minStake = Number(proposal.validation_params?.stake?.min ?? 0);
        const maxStake = Number(proposal.validation_params?.stake?.max ?? Number.POSITIVE_INFINITY);
        if (minStake > amount || amount > maxStake || proposal.ask_price > amount + 0.01) {
          throw new Error(`Proposta recusada pelo controle de stake. Limites informados: ${minStake || 'indisponível'}–${Number.isFinite(maxStake) ? maxStake : 'indisponível'}.`);
        }
        // Deliberately do not compare the model probability with payout break-even.
        // The user requested that payout economics must not block DEMO entries.
        // Keep only structural validation above (fresh proposal, positive payout,
        // supported contract, accepted duration and fixed stake). This can produce
        // negative-expectancy trades; DEMO-only account gating remains mandatory.

        if (!enabledRef.current) throw new Error('Execução pausada antes do envio da compra.');
        const activeAccount = accountRef.current;
        if (!activeAccount || !isDemoAccountType(activeAccount.account_type) || activeAccount.account_id !== account.account_id) {
          throw new Error('A conta DEMO mudou ou deixou de estar ativa.');
        }

        // Mark the buy as uncertain before sending. If the browser/app closes or
        // the reply is lost, the persisted lock prevents duplicate orders.
        pendingBuyRef.current = true;
        if (!persistState({ pendingBuy: true })) {
          pendingBuyRef.current = false;
          throw new Error('Não foi possível persistir a trava de compra. Compra cancelada.');
        }
        buyRequestSent = true;
        setMessage('Proposta válida recebida. Enviando compra DEMO uma única vez…');
        const buyReply = await ws.send<BuyReply>(buildBuyRequest({
          id: proposal.id,
          askPrice: proposal.ask_price,
        }, {
          source: 'bot-interno-ai',
          mode: 'demo',
          symbol: candidateSymbol,
          contract_type: candidateContractType,
          duration: allowedDuration.duration,
          duration_unit: allowedDuration.durationUnit,
        }));
        if (!buyReply.buy?.contract_id) {
          throw new Error('A compra não foi confirmada pela Deriv. O executor ficará bloqueado para evitar duplicidade.');
        }

        pendingBuyRef.current = false;
        lastSuccessfulCandidateRef.current = candidateKey;
        successfulTradesTodayRef.current += 1;
        const purchase = {
          contractId: buyReply.buy.contract_id,
          buyPrice: buyReply.buy.buy_price,
          at: buyReply.buy.purchase_time,
        };
        setLastPurchase(purchase);
        const operation: BotOperation = {
          contractId: buyReply.buy.contract_id,
          symbol: candidateSymbol,
          contractType: candidateContractType,
          stake: buyReply.buy.buy_price,
          currency: account.currency,
          purchaseTime: buyReply.buy.purchase_time,
          status: 'OPEN',
          profit: null,
          sellPrice: null,
          sellTime: null,
          martingaleEnabledAtEntry: martingaleAtEntry,
          martingaleStep: recoveryStepForTrade,
          recoveryDebtBefore,
          targetProfit: martingaleAtEntry && recoveryDebtBefore <= 0
            ? Math.max(0, proposal.payout - proposal.ask_price)
            : 0,
        };
        const nextOperations = [operation, ...operationsRef.current]
          .filter((item, index, rows) => rows.findIndex((candidate) => candidate.contractId === item.contractId) === index)
          .slice(0, 250);
        operationsRef.current = nextOperations;
        setOperations(nextOperations);
        seriesStakeExposureRef.current = recoveryDebtBefore > 0
          ? Number((seriesStakeExposureRef.current + buyReply.buy.buy_price).toFixed(2))
          : martingaleAtEntry ? Number(buyReply.buy.buy_price.toFixed(2)) : 0;
        if (!persistState({ pendingBuy: false, lastSuccessfulCandidateKey: candidateKey, successfulTradesToday: successfulTradesTodayRef.current, lastPurchase: purchase, operations: nextOperations, seriesStakeExposure: seriesStakeExposureRef.current })) {
          pendingBuyRef.current = true;
          setStatus('BLOCKED');
          setMessage(`Compra DEMO ${purchase.contractId} confirmada, mas a trava local não pôde ser gravada. Novas compras bloqueadas.`);
          return;
        }
        setStatus('PURCHASED');
        setMessage(`Compra DEMO confirmada · contrato ${buyReply.buy.contract_id} · duração ${allowedDuration.minLabel}. Monitorando os ticks em tempo real; solicitará encerramento após o primeiro tick pós-entrada se a Deriv permitir.`);
        void journal.refresh();
      } catch (error) {
        if (buyRequestSent) {
          if (isDerivApiError(error) && error.msgType === 'buy') {
            pendingBuyRef.current = false;
            persistState({ pendingBuy: false });
            setStatus('ERROR');
            setMessage(`A Deriv rejeitou a compra: ${error.message}. Nenhum contrato foi criado; a mesma oportunidade não será repetida.`);
          } else {
            pendingBuyRef.current = true;
            persistState({ pendingBuy: true });
            setStatus('BLOCKED');
            setMessage('Resposta da compra não confirmada. Para evitar duplicidade, o executor ficará bloqueado até o próximo dia. Confira o extrato da Deriv antes de qualquer nova tentativa.');
          }
        } else {
          setStatus('ERROR');
          if (isDerivApiError(error) && error.code === 'MarketIsClosed') {
            const synthetic = decision.continuousSynthetic === true;
            setMessage(synthetic
              ? `A Deriv rejeitou a proposta de ${candidateSymbol} com MarketIsClosed. Índices sintéticos são normalmente 24/7; o executor não enviou compra e continuará exigindo tick ao vivo e proposta válida. Confira se o símbolo retornado pela Deriv está ativo para este contrato.`
              : `A Deriv informou que ${candidateSymbol} está fechado neste momento. Nenhuma compra foi enviada; o coordenador deverá selecionar outro mercado elegível.`);
          } else {
            setMessage(error instanceof Error ? error.message : 'Falha ao solicitar proposta. Nenhuma compra foi enviada.');
          }
          // Keep this candidate locked during the current activation. An explicit
          // pause/re-arm clears this failed (not purchased) lock and retries now.
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    };

    void execute();
  }, [
    enabled,
    ws,
    isConnected,
    account,
    decision.status,
    decision.symbol,
    decision.contractType,
    decision.barrier,
    decision.probability,
    decision.evaluated,
    decision.reason,
    journal.predictOutcome,
    journal.refresh,
    openPositions,
    operations,
    persistState,
    entryGateOpen,
  ]);

  return {
    enabled,
    busy,
    status,
    message,
    lastPurchase,
    operations,
    martingaleEnabled,
    recoveryDebt,
    recoveryStep,
    setEnabled,
    setMartingaleEnabled,
    recordExternalSettlement: settleOperation,
  };
}
