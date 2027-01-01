import type { ProposalInfo, ProposalParams } from '../types';

/**
 * Build a New API proposal request from the app's typed proposal controls.
 * Keep field conversion in one place so schema-sensitive values are not
 * accidentally serialized differently by separate trading components.
 */
export function buildProposalRequest(
  params: ProposalParams,
  passthrough?: Record<string, unknown>
): Record<string, unknown> {
  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    throw new Error('Proposal amount must be a finite positive number.');
  }
  if (params.basis !== 'stake') {
    throw new Error('The current New API proposal schema supports stake basis only.');
  }
  if (!params.symbol || !/^\\w{2,30}$/.test(params.symbol)) {
    throw new Error('A valid underlying symbol is required.');
  }
  if (!params.contractType || !params.currency) {
    throw new Error('Contract type and currency are required.');
  }

  const request: Record<string, unknown> = {
    proposal: 1,
    amount: params.amount,
    basis: params.basis,
    contract_type: params.contractType,
    currency: params.currency,
    underlying_symbol: params.symbol,
  };

  if (params.dateExpiry !== undefined) {
    if (!Number.isInteger(params.dateExpiry) || params.dateExpiry <= 0) {
      throw new Error('Proposal date_expiry must be a positive integer.');
    }
    request.date_expiry = params.dateExpiry;
  } else {
    if (!Number.isInteger(params.duration) || params.duration <= 0) {
      throw new Error('Proposal duration must be a positive integer.');
    }
    if (!['d', 'm', 's', 'h', 't'].includes(params.durationUnit)) {
      throw new Error('Proposal duration_unit is invalid.');
    }
    request.duration = params.duration;
    request.duration_unit = params.durationUnit;
  }

  if (params.barrier !== undefined) {
    if (!Number.isFinite(params.barrier)) {
      throw new Error('Proposal barrier must be finite.');
    }
    // The New API proposal schema defines barrier as a numeric string.
    request.barrier = String(params.barrier);
  }

  if (passthrough) request.passthrough = passthrough;
  return request;
}

/**
 * Build the New API buy request. The price property is a JSON number, not a string.
 * Never retry this write automatically after an ambiguous transport failure.
 */
export function buildBuyRequest(
  proposal: Pick<ProposalInfo, 'id' | 'askPrice'> | { id: string; askPrice: number },
  passthrough?: Record<string, unknown>
): Record<string, unknown> {
  if (!proposal.id || !/^[\\w-]{32,128}$/.test(proposal.id)) {
    throw new Error('A valid Deriv proposal ID is required for purchase.');
  }
  if (!Number.isFinite(proposal.askPrice) || proposal.askPrice <= 0) {
    throw new Error('The proposal ask price must be a finite positive number.');
  }

  const request: Record<string, unknown> = {
    buy: proposal.id,
    price: proposal.askPrice,
  };
  if (passthrough) request.passthrough = passthrough;
  return request;
}

/**
 * Deriv account type is semantically DEMO/REAL. Normalize harmless formatting
 * differences from account snapshots, but never infer DEMO from the login ID.
 */
export function isDemoAccountType(accountType: unknown): boolean {
  return typeof accountType === 'string' && accountType.trim().toLowerCase() === 'demo';
}
