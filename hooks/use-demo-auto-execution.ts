'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { buildBuyRequest, buildProposalRequest as buildDerivProposalRequest, isDemoAccountType, isDerivApiError } from '@deriv/core';
import type { DerivAccount, DerivWS } from '@deriv/core';
import type { DailyTradingJournalResult } from '@/hooks/use-daily-trading-journal';
import type { MarketCoordinatorDecision } from '@/lib/ai/market-coordinator';
import { isDurationOfferError, resolveContractDuration } from '@/lib/ai/contract-duration';
import type { ContractsForResponse } from '@deriv/core';

interface ProposalReply {
  proposal?: {
    id: string;
    ask_price: number;
    payout: number;
    validation_params?: { stake?: { min?: string } };
  };
}

interface BuyReply {
  buy?: {
    contract_id: number;
    buy_price: number;
    purchase_time: number;
  };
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
}

export interface DemoAutoExecutionState {
  enabled: boolean;
  busy: boolean;
  status: 'OFF' | 'BLOCKED' | 'READY' | 'BUYING' | 'PURCHASED' | 'ERROR';
  message: string;
  lastPurchase: { contractId: number; buyPrice: number; at: number } | null;
  setEnabled: (enabled: boolean) => void;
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

    return {
      version: 1,
      dayKey: parsed.dayKey,
      lastAttemptAt: parsed.lastAttemptAt as number,
      lastCandidateKey: parsed.lastCandidateKey,
      lastSuccessfulCandidateKey: typeof parsed.lastSuccessfulCandidateKey === 'string' ? parsed.lastSuccessfulCandidateKey : '',
      pendingBuy: parsed.pendingBuy,
      successfulTradesToday: parsed.successfulTradesToday as number,
      lastPurchase,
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
}): DemoAutoExecutionState {
  const { ws, isConnected, account, decision, journal } = args;
  const [enabled, setEnabledState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<DemoAutoExecutionState['status']>('OFF');
  const [message, setMessage] = useState('Execução automática desligada.');
  const [lastPurchase, setLastPurchase] = useState<DemoAutoExecutionState['lastPurchase']>(null);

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
      ...overrides,
    };
    return writePersistedState(storageKey, state);
  }, [storageKey, lastPurchase]);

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
    const restored = saved?.dayKey === localDayRef.current ? saved : defaultPersistedState();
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
      if (!persistState(defaultPersistedState(todayKey))) {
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

    // Never derive the automatic stake from the account balance. The Deriv
    // proposal API accepts a monetary amount with at most two decimal places.
    const amount = Number(AUTO_STAKE_AMOUNT.toFixed(2));
    if (balance < amount) {
      setStatus('BLOCKED');
      setMessage(`Saldo DEMO insuficiente para a stake fixa de ${amount.toFixed(2)} ${account.currency}.`);
      return;
    }
    const neuralProbability = journal.predictOutcome({
      symbol: candidateSymbol,
      contractType: candidateContractType,
      amount,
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

        const buildProposalRequest = (duration: ReturnType<typeof resolveContractDuration>) =>
          buildDerivProposalRequest({
            contractType: candidateContractType,
            symbol: candidateSymbol,
            amount,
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
          proposalReply = await ws.send<ProposalReply>(buildProposalRequest(allowedDuration));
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
          proposalReply = await ws.send<ProposalReply>(buildProposalRequest(allowedDuration));
        }
        const proposal = proposalReply.proposal;
        if (!proposal || !proposal.id || !Number.isFinite(proposal.ask_price) || !Number.isFinite(proposal.payout) || proposal.payout <= 0) {
          throw new Error('A Deriv não retornou uma proposta válida.');
        }
        const minStake = Number(proposal.validation_params?.stake?.min ?? 0);
        if (minStake > amount || proposal.ask_price > amount + 0.01) {
          throw new Error(`Proposta recusada pelo controle de stake. Mínimo informado: ${minStake || 'indisponível'}.`);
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
        if (!persistState({ pendingBuy: false, lastSuccessfulCandidateKey: candidateKey, successfulTradesToday: successfulTradesTodayRef.current, lastPurchase: purchase })) {
          pendingBuyRef.current = true;
          setStatus('BLOCKED');
          setMessage(`Compra DEMO ${purchase.contractId} confirmada, mas a trava local não pôde ser gravada. Novas compras bloqueadas.`);
          return;
        }
        setStatus('PURCHASED');
        setMessage(`Compra DEMO confirmada · contrato ${buyReply.buy.contract_id} · duração ${allowedDuration.minLabel}. Aguardando liquidação e feedback do resultado.`);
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
    persistState,
  ]);

  return { enabled, busy, status, message, lastPurchase, setEnabled };
}
