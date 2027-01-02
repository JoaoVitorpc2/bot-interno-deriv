'use client';

import { useState, useCallback } from 'react';
import type { DerivWS } from '@deriv/core';
import { useAppTranslations } from '@/components/custom/i18n-provider';
import { parseSellPrice } from '../lib/open-contract-lifecycle.mjs';

interface SellResponse {
  sell: {
    contract_id: number;
    reference_id: number;
    sold_for: number;
    balance_after: number;
    transaction_id: number;
  };
}

export interface UseSellContractReturn {
  sellContract: (
    contractId: number,
    bidPrice: string,
    isValidToSell: boolean
  ) => Promise<void>;
  sellingId: number | null;
  sellError: string | null;
  clearSellError: () => void;
}

export function useSellContract(
  ws: DerivWS | null,
  isConnected: boolean
): UseSellContractReturn {
  const { localize } = useAppTranslations();
  const [sellingId, setSellingId] = useState<number | null>(null);
  const [sellError, setSellError] = useState<string | null>(null);

  const clearSellError = useCallback(() => setSellError(null), []);

  const sellContract = useCallback(
    async (contractId: number, bidPrice: string, isValidToSell: boolean) => {
      if (!ws || !isConnected) return;

      // Deriv requires the contract's current is_valid_to_sell flag for early sale.
      if (!isValidToSell) {
        setSellError(localize('This contract cannot currently be sold'));
        return;
      }

      if (!Number.isSafeInteger(contractId) || contractId <= 0) {
        setSellError(localize('Invalid contract ID'));
        return;
      }

      const minimumSellPrice = parseSellPrice(bidPrice);
      if (minimumSellPrice === null) {
        setSellError(localize('Invalid sell price'));
        return;
      }

      setSellingId(contractId);
      setSellError(null);

      try {
        // New API bid_price is a string; sell.price must be a JSON number.
        await ws.send<SellResponse>({ sell: contractId, price: minimumSellPrice });
      } catch (err) {
        setSellError(err instanceof Error ? err.message : localize('Sell failed'));
      } finally {
        setSellingId(null);
      }
    },
    [ws, isConnected, localize]
  );

  return { sellContract, sellingId, sellError, clearSellError };
}
