import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProposalParams } from '../packages/core/src/types';
import {
  buildBuyRequest,
  buildProposalRequest,
  isDemoAccountType,
} from '../packages/core/src/utils/trading-payloads';
import { calculateMartingaleRecoveryStake, MARTINGALE_MAX_RECOVERY_STEPS } from '../lib/ai/martingale';
import { advanceContractTickCount, buildContractUpdateHistoryRequest, buildMarketSellRequest, buildPortfolioRequest, canContinueDemoEntriesWithOpenContracts, findClosedContractResult, hasOneTickElapsedAfterEntry, isContractExplicitlyNotSellable, isContractSellable, isTerminalContractUpdate, nextProfitTableOffset, normalizeAccountTransactionContractId, normalizeOpenContractIds, parseContractMoney, PROFIT_TABLE_PAGE_SIZE, shouldSellAfterOneTick } from '../lib/ai/contract-lifecycle';
import {
  SCANNER_STREAM_WINDOW_SIZE,
  SCANNER_STREAM_ROTATION_MS,
  selectScannerStreamWindow,
} from '../lib/ai/scanner-stream-window';

const baseProposal: ProposalParams = {
  contractType: 'DIGITOVER',
  symbol: 'R_100',
  amount: 0.35,
  duration: 1,
  durationUnit: 't',
  basis: 'stake',
  currency: 'USD',
  barrier: 3,
};

test('proposal builder emits New API field names and string barrier', () => {
  const request = buildProposalRequest(baseProposal, { mode: 'demo' });
  assert.equal(request.proposal, 1);
  assert.equal(request.contract_type, 'DIGITOVER');
  assert.equal(request.underlying_symbol, 'R_100');
  assert.equal(request.duration_unit, 't');
  assert.equal(request.barrier, '3');
  assert.equal(typeof request.barrier, 'string');
  assert.deepEqual(request.passthrough, { mode: 'demo' });
});

test('proposal builder uses date_expiry instead of duration when selected', () => {
  const request = buildProposalRequest({
    ...baseProposal,
    dateExpiry: 1_900_000_000,
  });
  assert.equal(request.date_expiry, 1_900_000_000);
  assert.equal('duration' in request, false);
  assert.equal('duration_unit' in request, false);
});

test('proposal builder rejects unsupported payout basis and invalid amount', () => {
  assert.throws(
    () => buildProposalRequest({ ...baseProposal, basis: 'payout' }),
    /stake basis only/
  );
  assert.throws(
    () => buildProposalRequest({ ...baseProposal, amount: Number.NaN }),
    /finite positive number/
  );
});

test('buy builder emits numeric price and preserves optional passthrough', () => {
  const request = buildBuyRequest(
    { id: 'uw2mk7no3oktoRVVsB4Dz7TQnFfABuFDgO95dlxfMxRuPUsz', askPrice: 0.35 },
    { mode: 'demo' }
  );
  assert.equal(request.buy, 'uw2mk7no3oktoRVVsB4Dz7TQnFfABuFDgO95dlxfMxRuPUsz');
  assert.equal(request.price, 0.35);
  assert.equal(typeof request.price, 'number');
  assert.deepEqual(request.passthrough, { mode: 'demo' });
});

test('buy builder rejects malformed proposal identifiers and non-positive prices', () => {
  assert.throws(() => buildBuyRequest({ id: 'bad-id', askPrice: 0.35 }), /proposal ID/);
  assert.throws(
    () => buildBuyRequest({ id: 'uw2mk7no3oktoRVVsB4Dz7TQnFfABuFDgO95dlxfMxRuPUsz', askPrice: Number.NaN }),
    /finite positive number/
  );
});

test('automatic execution account gate accepts normalized DEMO labels only', () => {
  assert.equal(isDemoAccountType('demo'), true);
  assert.equal(isDemoAccountType('DEMO'), true);
  assert.equal(isDemoAccountType(' Demo '), true);
  assert.equal(isDemoAccountType('real'), false);
  assert.equal(isDemoAccountType('REAL'), false);
  assert.equal(isDemoAccountType('virtual'), false);
  assert.equal(isDemoAccountType(undefined), false);
  assert.equal(isDemoAccountType(null), false);
});

test('DEMO executor continues only when remaining positions are confirmed non-sellable', () => {
  assert.equal(canContinueDemoEntriesWithOpenContracts([], []), true);
  assert.equal(
    canContinueDemoEntriesWithOpenContracts([25910815999, 25911020039], [25910815999, 25911020039]),
    true
  );
  assert.equal(
    canContinueDemoEntriesWithOpenContracts([25910815999, 25911020039], [25910815999]),
    false
  );
  assert.equal(
    canContinueDemoEntriesWithOpenContracts([25910815999], []),
    false
  );
  assert.equal(
    canContinueDemoEntriesWithOpenContracts([0], [0]),
    false
  );
});

test('portfolio, contract update history and transaction helpers follow the New API schemas', () => {
  assert.deepEqual(buildPortfolioRequest(), { portfolio: 1 });
  assert.deepEqual(buildContractUpdateHistoryRequest(25913094219), {
    contract_update_history: 1,
    contract_id: 25913094219,
    limit: 999,
  });
  assert.deepEqual(buildContractUpdateHistoryRequest(25913094219, 500), {
    contract_update_history: 1,
    contract_id: 25913094219,
    limit: 500,
  });
  assert.throws(() => buildContractUpdateHistoryRequest(0), /positive contract_id/);
  assert.throws(() => buildContractUpdateHistoryRequest(25913094219, 1000), /between 1 and 999/);
  assert.equal(normalizeAccountTransactionContractId({
    action: 'buy',
    contract_id: 25913094219,
    transaction_id: 1001,
    transaction_time: 1_800_000_000,
  }), 25913094219);
  assert.equal(normalizeAccountTransactionContractId({
    action: 'sell',
    contract_id: '25913094219',
  }), 25913094219);
  assert.equal(normalizeAccountTransactionContractId({
    action: 'deposit',
    contract_id: null,
  }), null);
});

test('portfolio IDs are normalized and deduplicated before per-contract subscriptions', () => {
  assert.deepEqual(normalizeOpenContractIds([
    { contract_id: 25913094219 },
    { contract_id: '25913094219' },
    { contract_id: 25910815999 },
    { contract_id: 'invalid' },
    { contract_id: 0 },
    null,
  ]), [25913094219, 25910815999]);
});

test('per-contract stream updates count post-entry ticks from the initial snapshot', () => {
  const initial = {
    status: 'open',
    is_sold: 0,
    is_valid_to_sell: 1,
    entry_spot_time: 1_800_000_000,
    current_spot_time: 1_800_000_000,
  };
  assert.equal(advanceContractTickCount(0, true, initial), 0);
  const firstLiveTick = {
    ...initial,
    current_spot_time: 1_800_000_001,
  };
  assert.equal(advanceContractTickCount(0, false, firstLiveTick), 1);
  assert.equal(advanceContractTickCount(1, false, {
    ...firstLiveTick,
    current_spot_time: 1_800_000_002,
  }), 2);
  assert.equal(advanceContractTickCount(0, true, {
    ...initial,
    current_spot_time: 1_800_000_001,
  }), 1);
  assert.equal(shouldSellAfterOneTick({
    ...initial,
    monitor_ticks_after_entry: 1,
  }), true);
  assert.equal(shouldSellAfterOneTick({
    ...initial,
    monitor_ticks_after_entry: 0,
    current_spot_time: 1_800_000_005,
  }), false);
});

test('one-tick exit is detected from New API entry/current spot timestamps', () => {
  const afterOneTick = {
    status: 'open',
    is_sold: 0,
    is_valid_to_sell: 1,
    entry_spot_time: 1_800_000_000,
    current_spot_time: 1_800_000_001,
  };
  assert.equal(hasOneTickElapsedAfterEntry(afterOneTick), true);
  assert.equal(shouldSellAfterOneTick(afterOneTick), true);
  assert.equal(hasOneTickElapsedAfterEntry({
    ...afterOneTick,
    current_spot_time: 1_800_000_000,
  }), false);
  assert.equal(shouldSellAfterOneTick({
    ...afterOneTick,
    is_valid_to_sell: 0,
  }), false);
  assert.equal(shouldSellAfterOneTick({
    ...afterOneTick,
    current_spot_time: undefined,
  }), false);
  assert.equal(shouldSellAfterOneTick({
    ...afterOneTick,
    entry_spot_time: null,
  }), false);
  assert.equal(shouldSellAfterOneTick({
    ...afterOneTick,
    is_sold: 1,
    status: 'sold',
  }), false);
  assert.equal(shouldSellAfterOneTick({
    ...afterOneTick,
    entry_spot_time: 'not-a-time',
  }), false);
});

test('only explicit Deriv not-sellable flags permit DEMO entries to continue', () => {
  assert.equal(isContractExplicitlyNotSellable({ status: 'open', is_valid_to_sell: 0 }), true);
  assert.equal(isContractExplicitlyNotSellable({ status: 'open', is_valid_to_sell: '0' }), true);
  assert.equal(isContractExplicitlyNotSellable({ status: 'open', is_valid_to_sell: false }), true);
  assert.equal(isContractExplicitlyNotSellable({ status: 'open' }), false);
  assert.equal(isContractExplicitlyNotSellable({ status: 'open', is_valid_to_sell: null }), false);
  assert.equal(isContractExplicitlyNotSellable({ status: 'open', is_valid_to_sell: 1 }), false);
  assert.equal(isContractExplicitlyNotSellable({ status: 'sold', is_valid_to_sell: 0 }), false);
});

test('automatic liquidation sells only contracts Deriv marks as sellable', () => {
  assert.equal(isContractSellable({ status: 'open', is_valid_to_sell: 1 }), true);
  assert.equal(isContractSellable({ status: 'open', is_valid_to_sell: '1' }), true);
  assert.equal(isContractSellable({ status: 'open', is_valid_to_sell: true }), true);
  assert.equal(isContractSellable({ status: 'open', is_valid_to_sell: 0 }), false);
  assert.equal(isContractSellable({ status: 'open', is_valid_to_sell: false }), false);
  assert.equal(isContractSellable({ status: 'won', is_valid_to_sell: 1, is_sold: 1 }), false);
  assert.deepEqual(buildMarketSellRequest(25913094219), {
    sell: 25913094219,
    price: 0,
  });
  assert.throws(() => buildMarketSellRequest(0), /positive contract_id/);
});

test('contract settlement requires an explicit terminal flag or status', () => {
  assert.equal(isTerminalContractUpdate({ status: null, is_sold: 0, is_expired: 0 }), false);
  assert.equal(isTerminalContractUpdate({ status: 'open', is_sold: 0, is_expired: 0 }), false);
  assert.equal(isTerminalContractUpdate({ status: 'won' }), true);
  assert.equal(isTerminalContractUpdate({ status: 'lost' }), true);
  assert.equal(isTerminalContractUpdate({ status: 'sold' }), true);
  assert.equal(isTerminalContractUpdate({ status: 'cancelled' }), true);
  assert.equal(isTerminalContractUpdate({ is_sold: 1 }), true);
  assert.equal(isTerminalContractUpdate({ is_expired: '1' }), true);
});

test('profit table reconciles the exact closed contract by id', () => {
  const transactions = [
    { contract_id: 999, buy_price: 0.35, sell_price: 0.7, sell_time: 1_800_000_000 },
    { contract_id: 25913094219, buy_price: 0.35, sell_price: 0, sell_time: 1_800_000_030 },
  ];
  assert.deepEqual(findClosedContractResult(transactions, 25913094219), {
    profit: -0.35,
    sellPrice: 0,
    sellTime: 1_800_000_030,
  });
  assert.equal(findClosedContractResult(transactions, 123), null);
  assert.deepEqual(findClosedContractResult([
    { contract_id: '25913094219', buy_price: '0.35', sell_price: '0.63', sell_time: '1800000030' },
  ], 25913094219), {
    profit: 0.28,
    sellPrice: 0.63,
    sellTime: 1_800_000_030,
  });
  assert.equal(findClosedContractResult([
    { contract_id: 123, buy_price: 0.35, sell_price: null },
  ], 123), null);
});

test('profit-table reconciliation paginates past the first 500 closed contracts', () => {
  assert.equal(PROFIT_TABLE_PAGE_SIZE, 500);
  assert.equal(nextProfitTableOffset(0, 500), 500);
  assert.equal(nextProfitTableOffset(500, 500), 1000);
  assert.equal(nextProfitTableOffset(1000, 499), null);
  assert.equal(nextProfitTableOffset(0, 0), null);
  assert.equal(nextProfitTableOffset(-1, 500), null);
  assert.equal(nextProfitTableOffset(0, 500, 0), null);

  // The contract being reconciled may be on a later page of the closed history.
  const pages = [
    Array.from({ length: PROFIT_TABLE_PAGE_SIZE }, (_, index) => ({
      contract_id: 30_000_000_000 + index,
      buy_price: 0.35,
      sell_price: 0,
      sell_time: 1_800_000_000,
    })),
    [{
      contract_id: 25913094219,
      buy_price: 0.35,
      sell_price: 0,
      sell_time: 1_800_000_030,
    }],
  ];
  let offset = 0;
  let result = null as ReturnType<typeof findClosedContractResult>;
  for (const page of pages) {
    result = findClosedContractResult(page, 25913094219);
    if (result) break;
    const nextOffset = nextProfitTableOffset(offset, page.length);
    if (nextOffset === null) break;
    offset = nextOffset;
  }
  assert.equal(offset, 500);
  assert.deepEqual(result, {
    profit: -0.35,
    sellPrice: 0,
    sellTime: 1_800_000_030,
  });
});

test('contract money parser rejects missing and malformed settlement values', () => {
  assert.equal(parseContractMoney('0.35'), 0.35);
  assert.equal(parseContractMoney(-0.12), -0.12);
  assert.equal(parseContractMoney(''), null);
  assert.equal(parseContractMoney(null), null);
  assert.equal(parseContractMoney('not-a-number'), null);
  assert.equal(parseContractMoney(Number.POSITIVE_INFINITY), null);
});

test('scanner stream windows rotate across all 95 symbols without gaps', () => {
  const universe = Array.from({ length: 95 }, (_, index) => 'SYM_' + index);
  const visited: string[] = [];
  const visitedSet = new Set<string>();
  let offset = 0;

  while (visitedSet.size < universe.length) {
    const window = selectScannerStreamWindow(universe, offset, SCANNER_STREAM_WINDOW_SIZE);
    assert.ok(window.symbols.length > 0);
    assert.ok(window.symbols.length <= SCANNER_STREAM_WINDOW_SIZE);
    for (const symbol of window.symbols) {
      if (!visitedSet.has(symbol)) {
        visitedSet.add(symbol);
        visited.push(symbol);
      }
    }
    offset = window.nextOffset;
  }

  assert.deepEqual(visited, universe);
  assert.equal(visitedSet.size, universe.length);
});

test('scanner rotation constants remain bounded and timed', () => {
  assert.equal(SCANNER_STREAM_WINDOW_SIZE, 24);
  assert.equal(SCANNER_STREAM_ROTATION_MS, 20_000);
});

test('scanner window safely handles empty input and smaller adaptive windows', () => {
  assert.deepEqual(selectScannerStreamWindow([], 0, 24), { symbols: [], nextOffset: 0 });
  const symbols = ['R_10', 'R_25', 'R_50', 'R_75'];
  assert.deepEqual(selectScannerStreamWindow(symbols, 0, 2), {
    symbols: ['R_10', 'R_25'],
    nextOffset: 2,
  });
  assert.deepEqual(selectScannerStreamWindow(symbols, 2, 2), {
    symbols: ['R_50', 'R_75'],
    nextOffset: 0,
  });
});


test('martingale calculates a payout-aware recovery stake rounded up to cents', () => {
  const result = calculateMartingaleRecoveryStake({
    recoveryDebt: 0.63,
    profitRatio: 0.8,
    baseStake: 0.35,
    accountBalance: 100,
    seriesStakeExposure: 0.35,
    recoveryStep: 1,
  });
  assert.equal(result.stake, 0.79);
  assert.equal(result.reason, null);
});

test('martingale blocks recovery beyond the configured step limit', () => {
  const result = calculateMartingaleRecoveryStake({
    recoveryDebt: 0.63,
    profitRatio: 0.8,
    baseStake: 0.35,
    accountBalance: 100,
    seriesStakeExposure: 1.05,
    recoveryStep: MARTINGALE_MAX_RECOVERY_STEPS + 1,
  });
  assert.equal(result.stake, null);
  assert.match(result.reason ?? '', /etapas de recuperação/);
});

test('martingale blocks a required stake above account and series exposure caps', () => {
  const result = calculateMartingaleRecoveryStake({
    recoveryDebt: 0.63,
    profitRatio: 0.5,
    baseStake: 0.35,
    accountBalance: 100,
    seriesStakeExposure: 0.35,
    recoveryStep: 1,
  });
  assert.equal(result.stake, null);
  assert.match(result.reason ?? '', /acima do limite permitido/);
});

test('martingale blocks invalid payout ratios and exhausted series budgets', () => {
  const invalidQuote = calculateMartingaleRecoveryStake({
    recoveryDebt: 0.63,
    profitRatio: 0,
    baseStake: 0.35,
    accountBalance: 100,
    seriesStakeExposure: 0.35,
    recoveryStep: 1,
  });
  assert.equal(invalidQuote.stake, null);

  const exhausted = calculateMartingaleRecoveryStake({
    recoveryDebt: 0.63,
    profitRatio: 0.8,
    baseStake: 0.35,
    accountBalance: 100,
    seriesStakeExposure: 2.4,
    recoveryStep: 2,
  });
  assert.equal(exhausted.stake, null);
});
