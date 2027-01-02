import test from 'node:test';
import assert from 'node:assert/strict';
import { isContractClosed, parseSellPrice } from '../lib/open-contract-lifecycle.mjs';

test('new Deriv API open-contract fixture stays open with string prices', () => {
  const response = {
    msg_type: 'proposal_open_contract',
    proposal_open_contract: {
      contract_id: 11542203588,
      status: 'open',
      is_sold: 0,
      is_expired: 0,
      is_valid_to_sell: 1,
      bid_price: '12.34',
      buy_price: '10.00',
      current_spot: '1235.12',
      payout: '19.55',
      profit: '2.34',
      underlying_symbol: 'R_100',
    },
    subscription: { id: 'c84a793b-8a87-7999-ce10-9b22f7ceead3' },
  };

  assert.equal(isContractClosed(response.proposal_open_contract), false);
  assert.equal(parseSellPrice(response.proposal_open_contract.bid_price), 12.34);
});

test('recognizes a sold contract from the Deriv lifecycle flag', () => {
  assert.equal(isContractClosed({ status: 'open', is_sold: 1, is_expired: 0 }), true);
});

test('recognizes an expired contract from the Deriv lifecycle flag', () => {
  assert.equal(isContractClosed({ status: 'open', is_sold: 0, is_expired: 1 }), true);
});

test('recognizes terminal statuses even if a lifecycle flag is omitted', () => {
  assert.equal(isContractClosed({ status: 'won' }), true);
  assert.equal(isContractClosed({ status: 'lost' }), true);
});

test('does not mistake a missing status in a partial update for a closed contract', () => {
  assert.equal(isContractClosed({ is_sold: 0, is_expired: 0 }), false);
});

test('accepts numeric sell prices, including market-price zero', () => {
  assert.equal(parseSellPrice('0'), 0);
  assert.equal(parseSellPrice(1.25), 1.25);
});

test('rejects malformed or negative sell prices', () => {
  assert.equal(parseSellPrice(null), null);
  assert.equal(parseSellPrice(''), null);
  assert.equal(parseSellPrice('12,34'), null);
  assert.equal(parseSellPrice('not-a-number'), null);
  assert.equal(parseSellPrice(-0.01), null);
});
