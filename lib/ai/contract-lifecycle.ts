export interface ContractLifecycleUpdate {
  contract_id?: number | string;
  is_sold?: number | string | boolean | null;
  is_expired?: number | string | boolean | null;
  is_valid_to_sell?: number | string | boolean | null;
  entry_spot_time?: number | string | null;
  current_spot_time?: number | string | null;
  monitor_ticks_after_entry?: number;
  status?: string | null;
  profit?: string | number | null;
  sell_price?: string | number | null;
  sell_time?: number | null;
  date_expiry?: number | null;
  expiry_time?: number | null;
}

/**
 * Deriv's profit_table endpoint returns at most 500 closed contracts per page.
 * Continue with offset pagination while a full page is returned.
 */
export const PROFIT_TABLE_PAGE_SIZE = 500;

export function nextProfitTableOffset(
  currentOffset: number,
  receivedCount: number,
  pageSize = PROFIT_TABLE_PAGE_SIZE
): number | null {
  if (
    !Number.isSafeInteger(currentOffset) || currentOffset < 0 ||
    !Number.isSafeInteger(receivedCount) || receivedCount < 0 ||
    !Number.isSafeInteger(pageSize) || pageSize <= 0
  ) return null;

  return receivedCount < pageSize ? null : currentOffset + pageSize;
}

/**
 * Normalize contract IDs returned by portfolio or open-contract discovery.
 * Invalid IDs are discarded and duplicate IDs are subscribed only once.
 */
export function normalizeOpenContractIds(values: unknown[]): number[] {
  return Array.from(new Set(values.map((value) => {
    const raw = typeof value === 'object' && value !== null && 'contract_id' in value
      ? (value as { contract_id?: unknown }).contract_id
      : value;
    const id = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : Number.NaN;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }).filter((id): id is number => id !== null)));
}

export interface ContractUpdateHistoryEntry {
  display_name?: string;
  order_amount?: string;
  order_date?: number;
  order_type?: string;
  value?: string | null;
}

export interface AccountTransactionUpdate {
  action?: 'buy' | 'sell' | 'deposit' | 'withdrawal' | string;
  amount?: number;
  balance?: number;
  contract_id?: number | string | null;
  currency?: string;
  date_expiry?: number;
  purchase_time?: number;
  transaction_id?: number;
  transaction_time?: number;
  underlying_symbol?: string;
}

export function buildContractUpdateHistoryRequest(
  contractId: number,
  limit = 999
): { contract_update_history: 1; contract_id: number; limit: number } {
  if (!Number.isSafeInteger(contractId) || contractId <= 0) {
    throw new Error('A positive contract_id is required for contract_update_history.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 999) {
    throw new Error('contract_update_history limit must be between 1 and 999.');
  }
  return { contract_update_history: 1, contract_id: contractId, limit };
}

export function buildPortfolioRequest(): { portfolio: 1 } {
  return { portfolio: 1 };
}

export function normalizeAccountTransactionContractId(
  transaction: AccountTransactionUpdate
): number | null {
  const value = transaction.contract_id;
  const id = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export interface ClosedContractSummary {
  contract_id?: number | string | null;
  buy_price?: number | string | null;
  sell_price?: number | string | null;
  sell_time?: number | string | null;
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
  const row = transactions.find((transaction) =>
    transaction.contract_id !== null &&
    transaction.contract_id !== undefined &&
    Number(transaction.contract_id) === contractId
  );
  if (!row) return null;
  const buyPrice = parseContractMoney(row.buy_price);
  const sellPrice = parseContractMoney(row.sell_price);
  if (buyPrice === null || sellPrice === null) return null;
  const parsedSellTime = parseContractMoney(row.sell_time);

  return {
    profit: Number((sellPrice - buyPrice).toFixed(8)),
    sellPrice,
    sellTime: parsedSellTime !== null ? parsedSellTime : undefined,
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

/**
 * The New API requires is_valid_to_sell before an early sale. Do not infer
 * sellability from status, bid price, or elapsed time.
 */
export function isContractSellable(update: ContractLifecycleUpdate): boolean {
  return !isTerminalContractUpdate(update) && isSetFlag(update.is_valid_to_sell);
}

/**
 * True after Deriv reports a current spot timestamp later than the contract's
 * entry spot timestamp. This confirms at least one post-entry market tick.
 */
export function hasOneTickElapsedAfterEntry(update: ContractLifecycleUpdate): boolean {
  const entryTime = parseContractEpoch(update.entry_spot_time);
  const currentTime = parseContractEpoch(update.current_spot_time);
  return entryTime !== null && currentTime !== null && currentTime > entryTime;
}

/**
 * Count live proposal_open_contract stream updates after the entry snapshot.
 * The New API removed legacy tick index fields; each subsequent per-contract
 * spot update is therefore counted as one observed tick. On the initial
 * snapshot, spot timestamps identify contracts that already advanced before
 * monitoring attached.
 */
export function advanceContractTickCount(
  previousCount: number,
  isInitialUpdate: boolean,
  update: ContractLifecycleUpdate
): number {
  const safePrevious = Number.isSafeInteger(previousCount) && previousCount >= 0
    ? previousCount
    : 0;
  if (!isInitialUpdate) return safePrevious + 1;
  return Math.max(safePrevious, hasOneTickElapsedAfterEntry(update) ? 1 : 0);
}

function parseContractEpoch(value: unknown): number | null {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Only request an automatic early sale after a post-entry tick and API sellability confirmation. */
export function shouldSellAfterOneTick(update: ContractLifecycleUpdate): boolean {
  const monitoredTicks = update.monitor_ticks_after_entry;
  const oneTickObserved = Number.isSafeInteger(monitoredTicks)
    ? (monitoredTicks as number) >= 1
    : hasOneTickElapsedAfterEntry(update);
  return isContractSellable(update) && oneTickObserved;
}

/**
 * Distinguish an explicit API "not sellable" value from an omitted field.
 * An absent flag is unknown and must not release the DEMO entry gate.
 */
export function isContractExplicitlyNotSellable(update: ContractLifecycleUpdate): boolean {
  const value = update.is_valid_to_sell;
  return !isTerminalContractUpdate(update) &&
    (value === 0 || value === '0' || value === false);
}

/** Deriv market-sale request: price 0 means accept the current market price. */
export function buildMarketSellRequest(contractId: number): { sell: number; price: 0 } {
  if (!Number.isSafeInteger(contractId) || contractId <= 0) {
    throw new Error("A valid positive contract_id is required for a market sale.");
  }
  return { sell: contractId, price: 0 };
}

/**
 * The DEMO executor may continue while the startup sweep has only contracts
 * that Deriv explicitly confirmed open but not currently sellable. Any
 * unverified/ambiguous position keeps the entry gate closed.
 */
export function canContinueDemoEntriesWithOpenContracts(
  remainingContractIds: number[],
  confirmedNotSellableIds: number[]
): boolean {
  const confirmed = new Set(confirmedNotSellableIds);
  return remainingContractIds.every((contractId) =>
    Number.isSafeInteger(contractId) && contractId > 0 && confirmed.has(contractId)
  );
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
