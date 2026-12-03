import { expect, test } from 'bun:test';
import { postRouteExpense } from '../src/channel-ledger';
import { body, clock, setup } from './routing-fixture';

test('shared channel funding records recharge, observed balance and cost exactly once', async () => {
  const fixture = await setup();
  try {
    await fixture.store.system.write(sql => sql.run("UPDATE provider_accounts SET funding_id='shared' WHERE account_id IN ('acct_a','acct_b')"));
    const ledgerA = '/providers/prv_a/channel-ledger';
    const ledgerB = '/providers/prv_b/channel-ledger';
    const post = (path: string, request: object, key?: string) => fixture.call(fixture.platform, path, request, key);
    const read = async (path = ledgerA) => body(await fixture.call(fixture.platform, path));
    const credit = { account_id: 'acct_a', currency: 'CNY', reference: 'receipt-1', amount_micro: 250_000, note: 'confirmed channel recharge' };
    expect((await fixture.call(fixture.tenant, ledgerA)).status).toBe(403);
    expect((await post(ledgerB + '/recharges', credit)).status).toBe(404);
    expect((await read()).accounts[0].balance_micro).toBeNull();
    expect((await post(ledgerA + '/observations', { account_id: 'acct_a', currency: 'CNY', reference: 'statement-1', balance_micro: 1_000_000, note: 'upstream statement' })).status).toBe(201);
    const created = await post(ledgerA + '/recharges', credit, 'recharge-1');
    expect(created.status).toBe(201);
    const row = await body(created);
    expect(await body(await post(ledgerA + '/recharges', credit, 'recharge-1'))).toEqual(row);
    expect(await body(await post(ledgerB + '/recharges', { ...credit, account_id: 'acct_b' }))).toEqual(row);
    expect((await post(ledgerB + '/recharges', { ...credit, account_id: 'acct_b', amount_micro: 1 })).status).toBe(409);
    expect((await post(ledgerB + '/expenses', { account_id: 'acct_b', currency: 'USD', reference: 'call-1', amount_micro: 50_000, note: 'channel statement' })).status).toBe(409);
    expect((await post(ledgerB + '/expenses', { account_id: 'acct_b', currency: 'CNY', reference: 'call-1', amount_micro: 50_000, note: 'channel statement' })).status).toBe(201);
    for (const path of [ledgerA, ledgerB]) {
      const statement = await read(path);
      expect(statement.accounts[0]).toMatchObject({ funding_id: 'shared', balance_micro: 1_200_000, observed_balance_micro: 1_000_000,
        currency: 'CNY', credited_micro: 250_000, spent_micro: 50_000 });
      expect(statement.items.map((entry: { kind: string }) => entry.kind)).toEqual(['expense', 'recharge', 'balance_observation']);
    }
    const first = await read(ledgerA + '?limit=1');
    expect(first.total).toBe(3);
    expect((await fixture.call(fixture.platform, ledgerB + '?cursor=' + first.next_cursor)).status).toBe(422);
    await expect(fixture.store.system.write(sql => sql.run('DELETE FROM channel_ledger'))).rejects.toThrow('immutable');
  } finally { await fixture.close(); }
});

test('paid and received amounts create FIFO batches while opening funds retain unknown cost', async () => {
  const fixture = await setup();
  const path = '/providers/prv_a/channel-ledger';
  const common = { account_id: 'acct_a', currency: 'USD', note: 'supplier proof' };
  const post = (suffix: string, request: object, key?: string) => fixture.call(fixture.platform, path + suffix, request, key);
  const get = async (suffix = '') => body(await fixture.call(fixture.platform, path + suffix));
  try {
    expect((await post('/observations', { ...common, reference: 'opening', balance_micro: 5 })).status).toBe(201);
    const paid = { ...common, reference: 'first', amount_micro: 3, paid_cny_micro: 10 };
    const first = await body(await post('/recharges', paid, 'first'));
    expect(first.recharge_batch).toMatchObject({ paid_cny_micro: 10, received_micro: 3, remaining_micro: 3,
      rate_numerator: '10', rate_denominator: '3' });
    expect((await post('/recharges', { ...paid, paid_cny_micro: 11 })).status).toBe(409);
    const second = await body(await post('/recharges', { ...common, reference: 'second', amount_micro: 6, paid_cny_micro: 18 }));
    const a = await body(await post('/expenses', { ...common, reference: 'first-use', amount_micro: 6 }));
    expect(a.cost_basis).toMatchObject({ status: 'partial', allocated_micro: 1, unallocated_micro: 5, cost_cny_micro: 3 });
    const b = await body(await post('/expenses', { ...common, reference: 'second-use', amount_micro: 4 }));
    expect(b.cost_basis).toMatchObject({ status: 'allocated', allocated_micro: 4, unallocated_micro: 0, cost_cny_micro: 13 });
    const detail = `/expenses/${b.id}`;
    const recorded = await get(detail + '/cost');
    expect(recorded.allocations).toEqual([
      { batch_id: first.recharge_batch.batch_id, recharge_id: first.id, phase: 'estimate', amount_micro: 2, cost_cny_micro: 7 },
      { batch_id: second.recharge_batch.batch_id, recharge_id: second.id, phase: 'estimate', amount_micro: 2, cost_cny_micro: 6 },
    ]);
    const bill = { actual_amount_micro: 3, actual_cny_micro: 10, reference: 'bill-line-1', note: 'supplier corrected wallet debit' };
    expect((await post(detail + '/reconcile', bill)).status).toBe(422);
    expect((await fixture.call(fixture.tenant, path + detail + '/reconcile', bill, 'tenant')).status).toBe(403);
    const response = await post(detail + '/reconcile', bill, 'bill-1');
    expect(response.status).toBe(200);
    const confirmed = await body(response);
    expect(confirmed.entry).toMatchObject({ amount_micro: 4, cost_basis: b.cost_basis,
      reconciliation: bill, actions: ['read_cost'] });
    expect(confirmed.allocations.at(-1)).toMatchObject({ recharge_id: second.id, phase: 'adjustment', amount_micro: -1, cost_cny_micro: -3 });
    expect(await body(await post(detail + '/reconcile', bill, 'bill-1'))).toEqual(confirmed);
    expect((await post(detail + '/reconcile', { ...bill, actual_amount_micro: 8 }, 'bill-2')).status).toBe(409);
    expect((await post(`/expenses/${a.id}/reconcile`, bill, 'repeated-line')).status).toBe(409);
    const wallet = await get();
    expect(wallet.accounts[0]).toMatchObject({ currency: 'USD', balance_micro: 5, credited_micro: 9, spent_micro: 9 });
    expect(wallet.items.find((entry: { id: string }) => entry.id === second.id).recharge_batch)
      .toMatchObject({ remaining_micro: 5, remaining_cny_micro: 15 });
    expect(wallet.items.filter((entry: { kind: string }) => entry.kind === 'expense')).toHaveLength(2);
    expect((await post('/observations', { ...common, reference: 'latest', balance_micro: 5 })).status).toBe(201);
    const olderAdjustment = await post(`/expenses/${a.id}/reconcile`, {
      actual_amount_micro: 8, reference: 'bill-line-2', note: 'reported before latest observation',
    }, 'bill-3');
    expect(olderAdjustment.status).toBe(200);
    const older = await body(olderAdjustment);
    expect(older.entry.reconciliation.actual_cny_micro).toBeNull();
    expect(older.allocations.every((slice: { phase: string }) => slice.phase === 'estimate')).toBe(true);
    expect((await get()).accounts[0]).toMatchObject({ balance_micro: 5, spent_micro: 11 });
  } finally { await fixture.close(); }
});

test('metered expense posting retains quote and route linkage once without claiming an uncosted lot', async () => {
  const fixture = await setup();
  try {
    const path = '/providers/prv_a/channel-ledger';
    const charge = { tenant_id: fixture.tenantId, device_id: 'dev_lin', request_id: 'req_a', attempt_id: 'att_a',
      provider_id: 'prv_a', account_id: 'acct_a', model_id: 'mdl_m', deployment_id: 'dep_a', deployment_revision: 3,
      quote_id: 'quote_a', quote_revision: 1, currency: 'USD', amount_micro: '7', fx_revision: 8, amount_cny_micro: '50',
      observed_at: new Date(clock).toISOString(), lease_id: 'lease_a', usage_seq: 12, sales_cost_milli: 64 };
    const first = await fixture.store.system.write(sql => postRouteExpense(sql, charge, clock));
    const again = await fixture.store.system.write(sql => postRouteExpense(sql, charge, clock));
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(first.entry.id).toBe(again.entry.id);
    const detail = await body(await fixture.call(fixture.platform, `${path}/expenses/${first.entry.id}/cost`));
    expect(detail).toMatchObject({ route: charge, allocations: [], entry: {
      cost_basis: { status: 'uncosted', allocated_micro: 0, unallocated_micro: 7, cost_cny_micro: null, quote_cny_micro: '50' },
      amount_micro: 7, source: 'routing', reconciliation: null,
    } });
    expect((await fixture.call(fixture.platform, `/providers/prv_b/channel-ledger/expenses/${first.entry.id}/cost`)).status).toBe(404);
    const ledger = await body(await fixture.call(fixture.platform, path));
    expect(ledger.total).toBe(1);
    expect(ledger.accounts[0]).toMatchObject({ spent_micro: 7, balance_micro: null });
  } finally { await fixture.close(); }
});
