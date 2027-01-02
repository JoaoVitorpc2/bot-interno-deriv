'use client';

import { useEffect, useRef, useState } from 'react';
import { isDemoAccountType } from '@deriv/core';
import type { DerivAccount, DerivWS } from '@deriv/core';
import {
  buildMarketSellRequest,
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
  /** DEMO entries stay blocked until the initial portfolio pass has no open positions. */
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
}): AutoCloseDemoContractsState {
  const { ws, isConnected, account } = args;
  const [state, setState] = useState<AutoCloseDemoContractsState>({
    status: 'IDLE',
    message: 'Aguardando conta DEMO autenticada.',
    closedCount: 0,
    remainingContractIds: [],
    settlements: [],
    entryGateOpen: true,
  });
  const startedRef = useRef<{ ws: DerivWS; accountId: string } | null>(null);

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

          try {
            // Re-read the exact contract immediately before attempting a sale.
            const detailReply = await ws.send<OpenContractReply>({
              proposal_open_contract: 1,
              contract_id: contractId,
            });
            if (!active) return;
            const contract = detailReply.proposal_open_contract;
            if (!contract || normalizeContractId(contract.contract_id ?? 0) !== contractId) {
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
              continue;
            }

            if (!isContractSellable(contract)) {
              remainingContractIds.push(contractId);
              continue;
            }

            const sellReply = await ws.send<SellReply>(buildMarketSellRequest(contractId));
            if (!active) return;
            const sale = sellReply.sell;
            if (!sale || Number(sale.contract_id) !== contractId) {
              remainingContractIds.push(contractId);
              continue;
            }

            closedCount += 1;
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
            // A rejected or ambiguous sale is never retried automatically.
            // Leave it visible and keep the new-entry gate closed.
            remainingContractIds.push(contractId);
          }
        }

        if (!active) return;
        const uniqueRemaining = Array.from(new Set(remainingContractIds));
        const status: AutoCloseStatus = uniqueRemaining.length > 0 ? 'PARTIAL' : 'DONE';
        setState({
          status,
          message: uniqueRemaining.length > 0
            ? `Foram encerrados ${closedCount} contrato(s). ${uniqueRemaining.length} ainda permanecem abertos ou não puderam ser vendidos pela Deriv; novas entradas continuam bloqueadas.`
            : contractIds.length > 0
              ? `Liquidação inicial concluída: ${closedCount} contrato(s) encerrado(s) na conta DEMO.`
              : 'Portfólio DEMO conferido: não havia contratos abertos. Executor liberado.',
          closedCount,
          remainingContractIds: uniqueRemaining,
          settlements,
          entryGateOpen: uniqueRemaining.length === 0,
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

  return state;
}
