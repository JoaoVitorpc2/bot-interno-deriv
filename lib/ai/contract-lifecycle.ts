export interface ContractLifecycleUpdate {
  contract_id?: number | string;
  is_sold?: number | string | boolean | null;
  is_expired?: number | string | boolean | null;
  status?: string | null;
  profit?: string | number | null;
  sell_price?: string | number | null;
  sell_time?: number | null;
  date_expiry?: number | null;
  expiry_time?: number | null;
}

export interface ClosedContractSummary {
  contract_id?: number | null;
  buy_price?: number | null;
  sell_price?: number | null;
  sell_time?: number | null;
}

export interface SettledContractResult {
  profit: number;
  sellPrice: number;
  sellTime: number | undefined;
}

/**
 * profit_table is the New API's closed-contract history. Match by contract ID
 * and use Deriv's documented sell_price - buy_price calculation.
 */
export function findClosedContractResult(
  transactions: ClosedContractSummary[],
  contractId: number
): SettledContractResult | null {
  const row = transactions.find((transaction) => transaction.contract_id === contractId);
  if (!row ||
    typeof row.buy_price !== 'number' || !Number.isFinite(row.buy_price) ||
    typeof row.sell_price !== 'number' || !Number.isFinite(row.sell_price)
  ) return null;

  return {
    profit: Number((row.sell_price - row.buy_price).toFixed(8)),
    sellPrice: row.sell_price,
    sellTime: typeof row.sell_time === 'number' && Number.isFinite(row.sell_time)
      ? row.sell_time
      : undefined,
  };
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
