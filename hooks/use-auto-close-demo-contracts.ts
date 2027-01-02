'use client';

import { useEffect, useRef, useState } from 'react';
import { isDemoAccountType } from '@deriv/core';
import type { DerivAccount, DerivWS } from '@deriv/core';
import type { OpenPosition } from '@/hooks/use-open-positions';
import {
  buildMarketSellRequest,
  canContinueDemoEntriesWithOpenContracts,
  isContractExplicitlyNotSellable,
  isContractSellable,
  isTerminalContractUpdate,
  parseContractMoney,
} from '@/lib/ai/contract-lifecycle';

interface PortfolioContract {
  contract_id: number | string;
  buy_price?: number | string | null;
}

interface PortfolioReply {
  portfolio?: {
    contracts?: PortfolioContract[];
  };
}

interface OpenContractReply {
  proposal_open_contract?: {
    contract_id?: number | string;
    status?: string | null;
    is_sold?: number | string | boolean | null;
    is_expired?: number | string | boolean | null;
    is_valid_to_sell?: number | string | boolean | null;
    buy_price?: number | string | null;
    profit?: number | string | null;
    sell_price?: number | string | null;
    sell_time?: number | null;
  };
}

interface SellReply {
  sell?: {
    contract_id: number;
    sold_for: number | string;
    transaction_id?: number;
  };
}

export interface AutoCloseSettlement {
  contractId: number;
  profit: number;
  sellPrice: number;
  sellTime: number;
}

export type AutoCloseStatus = 'IDLE' | 'CHECKING' | 'DONE' | 'PARTIAL' | 'ERROR';

export interface AutoCloseDemoContractsState {
  status: AutoCloseStatus;
  message: string;
  closedCount: number;
  remainingContractIds: number[];
  settlements: AutoCloseSettlement[];
  /** DEMO entries stay blocked until the startup portfolio positions are all closed. */
  entryGateOpen: boolean;
}

function normalizeContractId(value: number | string): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Startup liquidation is deliberately restricted to DEMO. It loads the
 * account's complete portfolio, re-reads each contract, checks the API's
 * is_valid_to_sell flag, and sends sell at market only when permitted.
 */
export function useAutoCloseDemoContracts(args: {
  ws: DerivWS | null;
  isConnected: boolean;
  account: DerivAccount | null;
  openPositions: OpenPosition[];
}): AutoCloseDemoContractsState {
  const { ws, isConnected, account, openPositions } = args;
  const [state, setState] = useState<AutoCloseDemoContractsState>({
    status: 'IDLE',
    message: 'Aguardando conta DEMO autenticada.',
    closedCount: 0,
    remainingContractIds: [],
    settlements: [],
    entryGateOpen: true,
  });
  const startedRef = useRef<{ ws: DerivWS; accountId: string } | null>(null);
  const waitingForSellableRef = useRef(new Set<number>());
  const confirmedNotSellableRef = useRef(new Set<number>());
  const completedRef = useRef(new Set<number>());
  const attemptedSaleRef = useRef(new Set<number>());
  const inFlightSaleRef = useRef(new Set<number>());

  useEffect(() => {
    if (!account || !isDemoAccountType(account.account_type)) {
      startedRef.current = null;
      setState({
        status: 'IDLE',
        message: 'Liquidação automática não executada: somente a conta DEMO é afetada.',
        closedCount: 0,
        remainingContractIds: [],
        settlements: [],
        entryGateOpen: true,
      });
      return;
    }

    if (!ws || !isConnected) {
      startedRef.current = null;
      setState((current) => ({
        ...current,
        status: 'CHECKING',
        message: 'Aguardando a conexão autenticada da conta DEMO para conferir os contratos abertos.',
        entryGateOpen: false,
      }));
      return;
    }

    const accountId = account.account_id;
    if (startedRef.current?.ws === ws && startedRef.current.accountId === accountId) return;
    startedRef.current = { ws, accountId };

    let active = true;
    waitingForSellableRef.current.clear();
    confirmedNotSellableRef.current.clear();
    completedRef.current.clear();
    attemptedSaleRef.current.clear();
    inFlightSaleRef.current.clear();
    setState({
      status: 'CHECKING',
      message: 'Consultando o portfólio DEMO e encerrando os contratos que permitem venda imediata.',
      closedCount: 0,
      remainingContractIds: [],
      settlements: [],
      entryGateOpen: false,
    });

    const run = async () => {
      let closedCount = 0;
      const remainingContractIds: number[] = [];
      const settlements: AutoCloseSettlement[] = [];

      try {
        const portfolioReply = await ws.send<PortfolioReply>({ portfolio: 1 });
        if (!active) return;
        const contracts = portfolioReply.portfolio?.contracts;
        if (!Array.isArray(contracts)) {
          throw new Error('A Deriv não retornou a lista de contratos do portfólio.');
        }

        const contractIds = Array.from(new Set(
          contracts
            .map((contract) => normalizeContractId(contract.contract_id))
            .filter((contractId): contractId is number => contractId !== null)
        ));

        for (const contractId of contractIds) {
          if (!active) return;
          let saleRequestSent = false;

          try {
            // Re-read the exact contract immediately before attempting a sale.
            const detailReply = await ws.send<OpenContractReply>({
              proposal_open_contract: 1,
              contract_id: contractId,
            });
            if (!active) return;
            const contract = detailReply.proposal_open_contract;
            if (!contract || normalizeContractId(contract.contract_id ?? 0) !== contractId) {
              waitingForSellableRef.current.add(contractId);
              remainingContractIds.push(contractId);
              continue;
            }

            if (isTerminalContractUpdate(contract)) {
              const profit = parseContractMoney(contract.profit);
              const sellPrice = parseContractMoney(contract.sell_price);
              if (profit !== null && sellPrice !== null) {
                settlements.push({
                  contractId,
                  profit,
                  sellPrice,
                  sellTime: Number.isFinite(contract.sell_time)
                    ? contract.sell_time as number
                    : Math.floor(Date.now() / 1000),
                });
              }
              closedCount += 1;
              completedRef.current.add(contractId);
              continue;
            }

            if (!isContractSellable(contract)) {
              waitingForSellableRef.current.add(contractId);
              if (isContractExplicitlyNotSellable(contract)) {
                confirmedNotSellableRef.current.add(contractId);
              } else {
                confirmedNotSellableRef.current.delete(contractId);
              }
              remainingContractIds.push(contractId);
              continue;
            }

            confirmedNotSellableRef.current.delete(contractId);
            saleRequestSent = true;
            attemptedSaleRef.current.add(contractId);
            const sellReply = await ws.send<SellReply>(buildMarketSellRequest(contractId));
            if (!active) return;
            const sale = sellReply.sell;
            if (!sale || Number(sale.contract_id) !== contractId) {
              waitingForSellableRef.current.add(contractId);
              remainingContractIds.push(contractId);
              continue;
            }

            closedCount += 1;
            completedRef.current.add(contractId);
            waitingForSellableRef.current.delete(contractId);
            const soldFor = parseContractMoney(sale.sold_for);
            const buyPrice = parseContractMoney(contract.buy_price) ??
              parseContractMoney(contracts.find((item) =>
                normalizeContractId(item.contract_id) === contractId
              )?.buy_price);
            if (soldFor !== null && buyPrice !== null) {
              settlements.push({
                contractId,
                profit: Number((soldFor - buyPrice).toFixed(8)),
                sellPrice: soldFor,
                sellTime: Math.floor(Date.now() / 1000),
              });
            }
          } catch {
            // A rejected or ambiguous sale is never repeated automatically.
            // A failed status read can be retried when the live stream updates.
            waitingForSellableRef.current.add(contractId);
            if (saleRequestSent) attemptedSaleRef.current.add(contractId);
            remainingContractIds.push(contractId);
          }
        }

        if (!active) return;
        const uniqueRemaining = Array.from(new Set(remainingContractIds));
        const status: AutoCloseStatus = uniqueRemaining.length > 0 ? 'PARTIAL' : 'DONE';
        const canContinue = canContinueDemoEntriesWithOpenContracts(
          uniqueRemaining,
          Array.from(confirmedNotSellableRef.current)
        );
        setState({
          status,
          message: uniqueRemaining.length > 0
            ? canContinue
              ? `Foram encerrados ${closedCount} contrato(s). ${uniqueRemaining.length} posição(ões) continuam abertas, mas a Deriv confirmou que ainda não permitem venda antecipada. O executor DEMO está liberado e continuará monitorando essas posições.`
              : `Foram encerrados ${closedCount} contrato(s). ${uniqueRemaining.length} posição(ões) não puderam ser verificadas ou tiveram venda sem confirmação; novas entradas continuam bloqueadas.`
            : contractIds.length > 0
              ? `Liquidação inicial concluída: ${closedCount} contrato(s) encerrado(s) na conta DEMO.`
              : 'Portfólio DEMO conferido: não havia contratos abertos. Executor liberado.',
          closedCount,
          remainingContractIds: uniqueRemaining,
          settlements,
          entryGateOpen: uniqueRemaining.length === 0 || canContinue,
        });
      } catch (error) {
        if (!active) return;
        setState({
          status: 'ERROR',
          message: error instanceof Error
            ? `Não foi possível conferir o portfólio DEMO: ${error.message}. Novas entradas permanecem bloqueadas.`
            : 'Falha ao conferir o portfólio DEMO. Novas entradas permanecem bloqueadas.',
          closedCount,
          remainingContractIds,
          settlements,
          entryGateOpen: false,
        });
      }
    };

    void run();
    return () => {
      active = false;
      if (startedRef.current?.ws === ws && startedRef.current.accountId === accountId) {
        startedRef.current = null;
      }
    };
  }, [ws, isConnected, account?.account_id, account?.account_type]);

  // If Deriv initially marks a position as not sellable, keep watching the
  // existing all-open-contract stream. Sell it as soon as the API flips the
  // explicit flag; or release the lock when the stream confirms natural expiry.
  useEffect(() => {
    if (
      !ws ||
      !isConnected ||
      !account ||
      !isDemoAccountType(account.account_type) ||
      state.status !== 'PARTIAL'
    ) return;

    for (const position of openPositions) {
      const contractId = normalizeContractId(position.contract_id);
      if (
        contractId === null ||
        !waitingForSellableRef.current.has(contractId) ||
        completedRef.current.has(contractId)
      ) continue;

      if (isContractExplicitlyNotSellable(position)) {
        if (!confirmedNotSellableRef.current.has(contractId)) {
          confirmedNotSellableRef.current.add(contractId);
          setState((current) => {
            const canContinue = canContinueDemoEntriesWithOpenContracts(
              current.remainingContractIds,
              Array.from(confirmedNotSellableRef.current)
            );
            return {
              ...current,
              entryGateOpen: canContinue,
              message: canContinue
                ? 'A Deriv confirmou que as posições restantes não permitem venda antecipada. Executor DEMO liberado e monitorando.'
                : current.message,
            };
          });
        }
        continue;
      }

      if (isTerminalContractUpdate(position)) {
        completedRef.current.add(contractId);
        waitingForSellableRef.current.delete(contractId);
        confirmedNotSellableRef.current.delete(contractId);
        const profit = parseContractMoney(position.profit);
        const sellPrice = parseContractMoney(position.sell_price);
        setState((current) => {
          const remainingContractIds = current.remainingContractIds.filter((id) => id !== contractId);
          const nextSettlements = profit !== null && sellPrice !== null
            ? [...current.settlements, {
                contractId,
                profit,
                sellPrice,
                sellTime: Number.isFinite(position.sell_time)
                  ? position.sell_time as number
                  : Math.floor(Date.now() / 1000),
              }]
            : current.settlements;
          const allClosed = remainingContractIds.length === 0;
          const canContinue = canContinueDemoEntriesWithOpenContracts(
            remainingContractIds,
            Array.from(confirmedNotSellableRef.current)
          );
          return {
            ...current,
            status: allClosed ? 'DONE' : 'PARTIAL',
            message: allClosed
              ? 'Todos os contratos da conferência inicial foram encerrados ou liquidados pela Deriv. Executor liberado.'
              : canContinue
                ? 'As posições restantes continuam abertas, mas não estão vendáveis neste momento. Executor DEMO liberado e monitorando.'
                : current.message,
            closedCount: current.closedCount + 1,
            remainingContractIds,
            settlements: nextSettlements,
            entryGateOpen: allClosed || canContinue,
          };
        });
        continue;
      }

      if (
        !isContractSellable(position) ||
        attemptedSaleRef.current.has(contractId) ||
        inFlightSaleRef.current.has(contractId)
      ) continue;

      confirmedNotSellableRef.current.delete(contractId);
      inFlightSaleRef.current.add(contractId);
      attemptedSaleRef.current.add(contractId);
      setState((current) => ({
        ...current,
        entryGateOpen: false,
        message: 'A Deriv liberou a venda antecipada de uma posição. Aguardando confirmação antes de liberar novas entradas.',
      }));
      void ws.send<SellReply>(buildMarketSellRequest(contractId))
        .then((reply) => {
          const sale = reply.sell;
          if (!sale || Number(sale.contract_id) !== contractId) return;
          completedRef.current.add(contractId);
          waitingForSellableRef.current.delete(contractId);
          confirmedNotSellableRef.current.delete(contractId);
          const soldFor = parseContractMoney(sale.sold_for);
          const buyPrice = parseContractMoney(position.buy_price);
          setState((current) => {
            const remainingContractIds = current.remainingContractIds.filter((id) => id !== contractId);
            const allClosed = remainingContractIds.length === 0;
            const canContinue = canContinueDemoEntriesWithOpenContracts(
              remainingContractIds,
              Array.from(confirmedNotSellableRef.current)
            );
            const nextSettlements = soldFor !== null && buyPrice !== null
              ? [...current.settlements, {
                  contractId,
                  profit: Number((soldFor - buyPrice).toFixed(8)),
                  sellPrice: soldFor,
                  sellTime: Math.floor(Date.now() / 1000),
                }]
              : current.settlements;
            return {
              ...current,
              status: allClosed ? 'DONE' : 'PARTIAL',
              message: allClosed
                ? 'Todos os contratos da conferência inicial foram encerrados. Executor liberado.'
                : canContinue
                  ? 'As posições restantes não permitem venda antecipada neste momento. Executor DEMO liberado e monitorando.'
                  : current.message,
              closedCount: current.closedCount + 1,
              remainingContractIds,
              settlements: nextSettlements,
              entryGateOpen: allClosed || canContinue,
            };
          });
        })
        .catch(() => {
          // Keep the gate closed. The API may have received the sale even if
          // its acknowledgement was lost; never send a blind duplicate.
          setState((current) => ({
            ...current,
            entryGateOpen: false,
            message: 'Uma venda foi solicitada, mas a confirmação não chegou. Aguardando reconciliação antes de novas entradas.',
          }));
        })
        .finally(() => {
          inFlightSaleRef.current.delete(contractId);
        });
    }
  }, [ws, isConnected, account, openPositions, state.status]);

  return state;
}
