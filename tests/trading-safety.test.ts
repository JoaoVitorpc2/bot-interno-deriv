import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProposalParams } from '../packages/core/src/types';
import {
  buildBuyRequest,
  buildProposalRequest,
  isDemoAccountType,
} from '../packages/core/src/utils/trading-payloads';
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
