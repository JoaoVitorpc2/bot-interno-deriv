export interface ContractLifecycleUpdate {
  contract_id?: number | string;
  is_sold?: number | string | boolean | null;
  is_expired?: number | string | boolean | null;
  status?: string | null;
  profit?: string | number | null;
  sell_price?: string | number | null;
  sell_time?: number | null;
}

const TERMINAL_CONTRACT_STATUSES = new Set([
  'sold',
  'won',
  'lost',
  'cancelled',
]);

function isSetFlag(value: unknown): boolean {
  return value === 1 || value === '1' || value === true;
}

/**
 * Only explicit terminal flags/statuses release the bot's one-open-contract
 * lock. In particular, status=null is not evidence that a contract settled.
 */
export function isTerminalContractUpdate(
  update: ContractLifecycleUpdate
): boolean {
  const status = typeof update.status === 'string'
    ? update.status.trim().toLowerCase()
    : '';

  return isSetFlag(update.is_sold) ||
    isSetFlag(update.is_expired) ||
    TERMINAL_CONTRACT_STATUSES.has(status);
}

/** Parse Deriv monetary fields at the API boundary without treating blanks as 0. */
export function parseContractMoney(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
