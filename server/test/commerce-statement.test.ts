import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { startOneChain } from '../../tests/e2e/routing/one-chain-server';
import { iso } from '../src/credentials';
import { applied, connectDeviceSocket } from './routing-ws-fixture';

const capabilities = ['route_pool.v1', 'route_pool.exec.v1'];

test('the same signed sale stays fixed across distinct reconciled supplier costs', async () => {
  const fixture = await startOneChain({ production: true });
  const { info, api, service } = fixture;
  const edge = connectDeviceSocket(info.ws_url, info.device_token);
  // Route receipts must carry a workspace (contracts/work-item.md §2.6); the
  // fixture session supplies one before any usage is sent.
  const sessionId = randomUUID();
  const workspaceId = 'wsp_' + randomUUID().replaceAll('-', '');
  await service.store.tenant(info.tenant_id).write(sql => {
    sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
      [workspaceId, info.device_id, info.user_id, 'statement fixture', null]);
    sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,model,started_at,workspace_id,workspace_source)
      VALUES(?,?,?,?,?,?,?,?,'edge_root')`,
      [sessionId, info.device_id, info.user_id, 'codex', 'test', info.model_id, iso(Date.now()), workspaceId]);
  });
  const tenantPath = '/commerce/statement';
  const platformPath = `/platform/commerce/tenants/${info.tenant_id}/statement`;
  try {
    const channels = [
      { path: info.origin_channel, deployment: info.primary_deployment_id, currency: 'CNY', paid: 100_000, billed: 50_000, actualCny: 50_000 },
      { path: info.backup_channel, deployment: info.backup_deployment_id, currency: 'USD', paid: 400_000, billed: 7_000, actualCny: 28_000 },
    ];
    for (const channel of channels) {
      const account = (await api(channel.path)).accounts[0];
      expect(account.actions).toContain('read_procurement_default');
      const transaction = { account_id: account.account_id, currency: channel.currency, note: 'Fixture supplier statement' };
      await api(channel.path + '/observations', { ...transaction, balance_micro: 0, reference: 'statement-new-opening' });
      await api(channel.path + '/recharges', { ...transaction, amount_micro: 100_000, paid_cny_micro: channel.paid,
        reference: 'statement-typed-recharge' });
    }
    expect(await edge.hello({ capabilities })).toMatchObject({ capabilities });
    const config = await edge.nextOf('config');
    expect(await edge.call({ ...applied('statement-config', config.revision, config.route_pool.projection_id),
      policy_revision: config.policy.policy_revision })).toMatchObject({ ok: true });
    let lease = await edge.call({ type: 'lease_request', id: 'statement-lease', op_id: 'statement-lease' });
    expect(lease.type).toBe('lease');
    const identifiers: { request: string; lease: string }[] = [];
    for (const [index, channel] of channels.entries()) {
      const route = config.routes.find((candidate: { deployment_id: string }) => candidate.deployment_id === channel.deployment);
      const request_id = `req_statement_${index}`;
      const attempt_id = `att_statement_${index}`;
      const seq = index + 1;
      const { lease_id } = lease;
      const item = { seq, request_id, attempt_id, lease_id, session_id: sessionId, provider_id: route.provider_id,
        model: info.model_id, model_id: info.model_id, deployment_id: route.deployment_id,
        deployment_revision: route.deployment_revision, config_revision: config.revision,
        projection_id: config.route_pool.projection_id, rate_version_id: config.rates[0].rate_version_id,
        attempts: [{ attempt_id, deployment_id: route.deployment_id, deployment_revision: route.deployment_revision, outcome: 'completed' }],
        input_tokens: 10_000, output_tokens: 2_000, cache_read_tokens: 0, cache_write_tokens: 0,
        cost_milli: 64, at: iso(Date.now()), complete: true, status: 'ok', measurement_basis: 'upstream_usage' };
      expect(await edge.call({ type: 'usage', id: `statement-usage-${index}`, batch: [item] })).toMatchObject({ type: 'events_ack', ack_seq: seq });
      const settlement = `statement-settle-${index}`;
      lease = await edge.call({ type: 'lease_renew', id: settlement, op_id: settlement, lease_id, used_milli: 64,
        ...(lease.model_budgets && { model_used_milli: { [info.model_id]: 64 } }), usage_through_seq: seq });
      expect(lease).toMatchObject({ settled_lease_id: lease_id });
      identifiers.push({ request: request_id, lease: lease_id });
    }
    const owner = () => api(tenantPath, undefined, undefined, info.owner_session);
    await expect(api(platformPath, undefined, undefined, info.owner_session)).rejects.toThrow('HTTP 403');
    await expect(api(tenantPath)).rejects.toThrow('HTTP 403');
    const initialTenant = await owner();
    expect(initialTenant.total).toBe(2);
    const before = await api(platformPath);
    expect(before.total).toBe(2);
    const expenseIds: string[] = [];
    const accountIds: string[] = [];
    for (const [index, channel] of channels.entries()) {
      const { request, lease: leaseId } = identifiers[index]!;
      const measured = initialTenant.items.find((row: { request_id: string }) => row.request_id === request);
      expect(measured).toMatchObject({ model_id: info.model_id, lease_id: leaseId, charged_milli: 64,
        settlement_status: 'settled', rate_version_id: config.rates[0].rate_version_id, rounding: 'ceil_milli_per_request',
        rates: { input_milli_per_mtok: 4_000, output_milli_per_mtok: 12_000 } });
      for (const key of ['procurement', 'account_id', 'provider_id', 'deployment_id', 'quote_id', 'fx_revision', 'actual_cny_micro']) {
        expect(measured).not.toHaveProperty(key);
      }
      const { procurement } = before.items.find((row: { request_id: string }) => row.request_id === request);
      expect(procurement).toMatchObject({ lease_id: leaseId, currency: channel.currency,
        amount_micro: index ? '6667' : '50000', amount_cny_micro: '50000', state: 'posted' });
      expect(typeof procurement.expense_id).toBe('string');
      expenseIds.push(procurement.expense_id);
      accountIds.push(procurement.account_id);
      const expense = `${channel.path}/expenses/${procurement.expense_id}`;
      const estimated = await api(expense + '/cost');
      expect(estimated.entry.cost_basis.cost_cny_micro).toBe(index ? 26_668 : 50_000);
      expect(estimated.route).toMatchObject({ request_id: request, lease_id: leaseId, sales_cost_milli: 64 });
      await api(expense + '/reconcile', { actual_amount_micro: channel.billed, actual_cny_micro: channel.actualCny,
        reference: `statement-invoice-line-${index}`, note: 'Confirmed supplier line' });
    }
    // The historic expense link uses the original recorded account even if its current wallet changes.
    await service.store.system.write(sql => sql.run('UPDATE provider_accounts SET funding_id=? WHERE account_id=?', ['wallet_after_statement', accountIds[1]!]));
    expect((await api(`${channels[1]!.path}/expenses/${expenseIds[1]}/cost`)).entry.reconciliation.actual_cny_micro).toBe(28_000);
    const after = await api(platformPath);
    for (const [index, channel] of channels.entries()) {
      const { request } = identifiers[index]!;
      expect(after.items.find((row: { request_id: string }) => row.request_id === request)).toMatchObject({ charged_milli: 64,
        procurement: { expense_id: expenseIds[index], actual_amount_micro: channel.billed, actual_cny_micro: channel.actualCny } });
    }
    expect(await owner()).toEqual(initialTenant);
    const ledger = await api(tenantPath + '?kind=ledger&q=settle', undefined, undefined, info.owner_session);
    expect(ledger.items.filter((row: { kind: string }) => row.kind === 'settle').map((row: { amount_milli: number }) => row.amount_milli)).toEqual([64, 64]);

    await api(`/platform/models/${info.model_id}/official-prices`, { expected_revision: 0, model_identity_revision: 1,
      model_reference: 'fixture', source_url: 'https://maker.fixture.test/model', pricing_url: 'https://maker.fixture.test/prices',
      currency: 'CNY', prices: { input: '1000000', output: '2000000', cache_read: '0', cache_write: '0' }, valid_from: iso(Date.now() - 60_000) });
    const prices = config.routes.map((route: { provider_id: string }) => ({ model_id: info.model_id, provider_id: route.provider_id,
      anchor_revision: 1, fx_revision: null, discount_ppm: 1_000_000 }));
    const recomputed = await api(platformPath + '/repricing', { prices, through: iso(Date.now()), reason: 'Historical sales review' });
    expect(recomputed).toMatchObject({ usage_count: 2, repriced_milli: 28, old_attributable_milli: 128, delta_comparable_milli: -100 });
    const priced = await owner();
    for (const row of priced.items) {
      expect(row).toMatchObject({ charged_milli: 64, repricing: { status: 'recomputed', original_charged_milli: 64, recomputed_milli: 14 } });
      for (const field of ['procurement', 'provider_id', 'account_id', 'deployment_id', 'quote_id', 'actual_cny_micro']) {
        expect(row).not.toHaveProperty(field);
        expect(row.repricing).not.toHaveProperty(field);
        expect(row.repricing.sale_basis).not.toHaveProperty(field);
      }
    }
    expect(await api(tenantPath + '?kind=ledger&q=settle', undefined, undefined, info.owner_session)).toEqual(ledger);
  } finally {
    edge.close();
    await fixture.close();
  }
});
