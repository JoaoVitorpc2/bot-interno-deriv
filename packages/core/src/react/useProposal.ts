'use client';

import { useState, useEffect, useRef } from 'react';
import type { DerivWS } from '../ws';
import type { ProposalResponse, ProposalInfo, ProposalParams } from '../types';
import { buildProposalRequest } from '../utils/trading-payloads';

interface UseProposalReturn {
  proposal: ProposalInfo | null;
}

export function useProposal(
  ws: DerivWS | null,
  isConnected: boolean,
  params: ProposalParams | null
): UseProposalReturn {
  const [proposal, setProposal] = useState<ProposalInfo | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    // Forget previous proposal subscription
    if (unsubRef.current) {
      unsubRef.current();
      unsubRef.current = null;
    }

    if (!ws || !isConnected || !params || params.amount <= 0) {
      return;
    }

    let cancelled = false;

    const payload = buildProposalRequest(params);

    ws.subscribe(payload, (data) => {
      if (cancelled) return;
      const resp = data as unknown as ProposalResponse;
      if (resp.proposal) {
        setProposal({
          id: resp.proposal.id,
          askPrice: resp.proposal.ask_price,
          payout: resp.proposal.payout,
          longcode: resp.proposal.longcode,
          minStake: parseFloat(resp.proposal.validation_params?.stake?.min ?? '0'),
          maxPayout: parseFloat(resp.proposal.validation_params?.payout?.max ?? '0'),
        });
      }
    }).then((sub) => {
      if (cancelled) {
        sub.unsubscribe();
      } else {
        unsubRef.current = sub.unsubscribe;
      }
    }).catch(() => {
      if (!cancelled) setProposal(null);
    });

    return () => {
      cancelled = true;
      setProposal(null);
      if (unsubRef.current) {
        unsubRef.current();
        unsubRef.current = null;
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally using individual param fields to avoid re-subscribing on object reference changes
  }, [ws, isConnected, params?.contractType, params?.symbol, params?.amount, params?.duration, params?.durationUnit, params?.barrier, params?.basis, params?.currency, params?.dateExpiry]);

  return { proposal };
}
