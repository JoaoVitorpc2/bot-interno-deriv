import test from 'node:test';
import assert from 'node:assert/strict';
import { DerivWS } from '../packages/core/src/ws/deriv-ws';
import { isTerminalContractUpdate, findClosedContractResult } from '../lib/ai/contract-lifecycle';

type Handler = ((event: { data: string }) => void) | null;

class FakeWebSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: Handler = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  private nextSubscription = 0;

  constructor(_url: string) {
    queueMicrotask(() => this.onopen?.());
  }

  send(raw: string) {
    const request = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(request);
    const reqId = request.req_id as number;
    if (request.proposal_open_contract === 1) {
      const contractId = request.contract_id as number;
      const subscriptionId = `contract-${contractId}-${++this.nextSubscription}`;
      queueMicrotask(() => this.push({
        msg_type: 'proposal_open_contract',
        req_id: reqId,
        proposal_open_contract: { contract_id: contractId, status: 'open', is_sold: 0, is_expired: 0 },
        subscription: { id: subscriptionId },
      }));
    } else if (request.transaction === 1) {
      const subscriptionId = `transaction-${++this.nextSubscription}`;
      queueMicrotask(() => this.push({
        msg_type: 'transaction',
        req_id: reqId,
        transaction: { action: 'buy', contract_id: 910001, transaction_id: 1001, transaction_time: 1_800_000_001 },
        subscription: { id: subscriptionId },
      }));
    } else if (typeof request.forget === 'string') {
      queueMicrotask(() => this.push({ msg_type: 'forget', req_id: reqId, forget: request.forget }));
    }
  }

  push(data: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

test('DerivWS completes five sequential contract subscriptions and forgets each stream', async () => {
  const originalWebSocket = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    FakeWebSocket as unknown as typeof WebSocket;

  const client = new DerivWS('wss://mock.deriv.invalid/websockets/v3');
  try {
    await client.connect();
    const fakeSocket = (client as unknown as { ws: FakeWebSocket }).ws;
    const completed: number[] = [];

    for (let index = 1; index <= 5; index += 1) {
      const contractId = 900000 + index;
      const updates: Array<Record<string, unknown>> = [];
      const subscription = await client.subscribe(
        { proposal_open_contract: 1, contract_id: contractId },
        (data) => updates.push(data)
      );

      assert.ok(subscription.subscriptionId, 'subscription ID must be registered');
      assert.equal(
        (updates[0].proposal_open_contract as Record<string, unknown>).status,
        'open'
      );

      const terminalUpdate = {
        msg_type: 'proposal_open_contract',
        proposal_open_contract: {
          contract_id: contractId,
          status: index % 2 === 0 ? 'lost' : 'won',
          is_sold: 1,
          is_expired: 1,
          profit: index % 2 === 0 ? '-0.35' : '0.28',
          sell_price: index % 2 === 0 ? '0' : '0.63',
          sell_time: 1_800_000_000 + index,
        },
        subscription: { id: subscription.subscriptionId },
      };
      fakeSocket.push(terminalUpdate);

      assert.equal(updates.length, 2, 'terminal update must reach the registered callback');
      const settled = updates[1].proposal_open_contract as Record<string, unknown>;
      assert.equal(isTerminalContractUpdate(settled), true);
      assert.equal(settled.contract_id, contractId);
      completed.push(contractId);

      await subscription.unsubscribe();
      assert.equal(
        fakeSocket.sent.filter((message) => message.forget === subscription.subscriptionId).length,
        1,
        'the exact stream must be forgotten after settlement'
      );

      // Reconciliation must use the exact contract ID and accept both wins and losses.
      const profit = Number(settled.profit);
      const closed = findClosedContractResult([{
        contract_id: contractId,
        buy_price: 0.35,
        sell_price: Number(settled.sell_price),
        sell_time: Number(settled.sell_time),
      }], contractId);
      assert.equal(closed?.profit, Number((profit).toFixed(8)));
    }

    assert.deepEqual(completed, [900001, 900002, 900003, 900004, 900005]);
    const contractSubscriptions = fakeSocket.sent.filter((message) => message.proposal_open_contract === 1);
    assert.equal(
      contractSubscriptions.length,
      5,
      'each open position must receive its own contract-specific subscription'
    );
    assert.deepEqual(
      contractSubscriptions.map((message) => message.contract_id),
      completed,
      'every subscription must carry the exact contract_id from the account portfolio'
    );
  } finally {
    client.disconnect();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  }
});

test('transaction subscription streams account buys and sells with contract_id', async () => {
  const originalWebSocket = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
    FakeWebSocket as unknown as typeof WebSocket;

  const client = new DerivWS('wss://mock.deriv.invalid/websockets/v3');
  try {
    await client.connect();
    const fakeSocket = (client as unknown as { ws: FakeWebSocket }).ws;
    const updates: Array<Record<string, unknown>> = [];
    const subscription = await client.subscribe(
      { transaction: 1 },
      (data) => updates.push(data)
    );

    assert.ok(subscription.subscriptionId);
    assert.equal(updates[0].msg_type, 'transaction');
    assert.equal(
      (updates[0].transaction as Record<string, unknown>).action,
      'buy'
    );

    fakeSocket.push({
      msg_type: 'transaction',
      transaction: {
        action: 'sell',
        contract_id: 910001,
        transaction_id: 1002,
        transaction_time: 1_800_000_005,
      },
      subscription: { id: subscription.subscriptionId },
    });

    assert.equal(updates.length, 2);
    const sell = updates[1].transaction as Record<string, unknown>;
    assert.equal(sell.action, 'sell');
    assert.equal(sell.contract_id, 910001);

    await subscription.unsubscribe();
    assert.equal(
      fakeSocket.sent.filter((message) => message.forget === subscription.subscriptionId).length,
      1
    );
  } finally {
    client.disconnect();
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  }
});
