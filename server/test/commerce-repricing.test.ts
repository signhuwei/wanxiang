import { expect, test } from 'bun:test';
import { body, minutes, setup, type RoutingFixture } from './routing-fixture';

const anchorPath = '/models/mdl_m/official-prices';
const path = (f: RoutingFixture) => `/commerce/tenants/${f.tenantId}/statement`;
const rule = { model_id: 'mdl_m', provider_id: 'prv_a', anchor_revision: 1, fx_revision: 1, discount_ppm: 500_000, basis_note: 'Official standard tier' };
const anchor = {
  expected_revision: 0, model_identity_revision: 1, model_reference: 'm-20261121', source_url: 'https://maker.example.test/m',
  pricing_url: 'https://maker.example.test/pricing', currency: 'USD', valid_from: minutes(-40),
  prices: { input: '2000000', output: '4000000', cache_read: '1000000', cache_write: '2000000' },
};

async function publishInputs(f: RoutingFixture) {
  const fx = await f.call(f.platform, '/procurement/fx-rates', { base_currency: 'USD', quote_currency: 'CNY',
    expected_fx_revision: 0, rate_numerator: '7', rate_denominator: '1', observed_at: minutes(-30), valid_from: minutes(-30),
    valid_until: minutes(60), source: { kind: 'manual' }, reason: 'Historical audit' }, 'repricing-fx');
  expect(fx.status).toBe(201);
  expect((await f.call(f.platform, anchorPath, anchor, 'repricing-anchor')).status).toBe(201);
}

test('historical batches preserve original settlement, snapshot all usage and choose conservative comparable rates', async () => {
  const f = await setup();
  const db = f.store.tenant(f.tenantId);
  const statement = path(f), batchPath = statement + '/repricing';
  try {
    await publishInputs(f);
    expect((await f.call(f.platform, anchorPath, { ...anchor, expected_revision: 1, valid_from: minutes(-20),
      prices: { input: '1000000', output: '12000000', cache_read: '200000', cache_write: '6000000' } }, 'second-anchor')).status).toBe(201);
    await db.write(sql => {
      sql.run(`INSERT INTO leases(id,device_id,user_id,budget_milli,used_milli,expires_at,status)
        SELECT 'lease_old',id,user_id,100,64,?,'settled' FROM devices WHERE id='dev_lin'`, [minutes(-5)]);
      sql.run(`INSERT INTO ledger(id,kind,amount_milli,lease_id,at) VALUES ('led_old','settle',64,'lease_old',?)`, [minutes(-7)]);
      for (const [seq, provider, model, complete, at, lease] of [
        [1, 'prv_a', 'mdl_m', 1, minutes(-8), 'lease_old'], [2, null, 'mdl_m', 1, minutes(-6), null],
        [3, 'prv_a', 'mdl_m', 0, minutes(-6), null], [4, 'prv_a', 'missing-model', 1, minutes(-6), null],
        [5, 'prv_a', 'mdl_legacy', 1, minutes(-6), null], [6, 'custom-supplier', 'mdl_m', 1, minutes(-6), null],
        [7, 'prv_a', 'mdl_m', 1, minutes(0), null],
      ] as const) sql.run(`INSERT INTO usage(device_id,seq,request_id,lease_id,provider_id,model_id,input_tokens,output_tokens,
        cache_read_tokens,cache_write_tokens,cost_milli,status,at,complete,settlement_status)
        VALUES ('dev_lin',?,?,?,?,?,10000,2000,200,100,64,'ok',?,?,'pending')`, [seq, 'req_' + seq, lease, provider, model, at, complete]);
    });
    const draft = { through: minutes(-1), reason: 'Historical sales audit', prices: [rule,
      { ...rule, provider_id: 'prv_b', discount_ppm: 1_000_000, anchor_revision: 2, basis_note: 'Alternative comparable tier' }] };
    expect((await f.call(f.tenant, batchPath + '/preview', draft)).status).toBe(403);
    expect((await f.call(f.outsider, batchPath)).status).toBe(403);
    expect((await f.call(f.platform, batchPath, draft)).status).toBe(422);
    const preview = await body(await f.call(f.platform, batchPath + '/preview', draft));
    expect(preview).toMatchObject({ usage_count: 6, repriced_count: 2, pending_count: 4,
      by_status: { recomputed: 1, estimated: 1, pending: 4 }, pending_reasons: { incomplete_usage: 1, missing_model: 1, missing_price: 1, provider_unknown: 1 },
      old_attributable_rows: 1, old_attributable_milli: 64, repriced_milli: 343, delta_comparable_rows: 1, delta_comparable_milli: 36 });
    expect((await body(await f.call(f.platform, batchPath))).total).toBe(0);
    const posted = await f.call(f.platform, batchPath, draft, 'audit-1');
    expect(posted.status).toBe(201);
    const first = await body(posted);
    expect(first).toMatchObject({ revision: 1, usage_count: 6, repriced_milli: 343, actions: ['read'] });
    expect(await body(await f.call(f.platform, batchPath, { ...draft, prices: [...draft.prices].reverse() }, 'audit-1'))).toEqual(first);
    expect((await f.call(f.platform, batchPath, { ...draft, reason: 'Altered' }, 'audit-1')).status).toBe(409);
    const { items } = await body(await f.call(f.platform, statement));
    const byRequest = Object.fromEntries(items.map((row: { request_id: string }) => [row.request_id, row]));
    expect(byRequest.req_1).toMatchObject({ charged_milli: 64, settlement_id: 'led_old', repricing: { status: 'recomputed',
      original_charged_milli: 64, recomputed_milli: 100, delta_milli: 36, batch_revision: 1, sale_basis: {
        anchor_revision: 1, fx_revision: 1, pricing_url: anchor.pricing_url, basis_note: rule.basis_note,
      } } });
    expect(byRequest.req_2.repricing).toMatchObject({ status: 'estimated', reason_code: 'highest_known_rates', original_charged_milli: null,
      recomputed_milli: 243, delta_milli: null, rates: { input_milli_per_mtok: 7000, output_milli_per_mtok: 84000,
        cache_read_milli_per_mtok: 3500, cache_write_milli_per_mtok: 42000 }, sale_basis: { anchor_revision: null } });
    expect(byRequest.req_7.repricing).toBeNull();
    const pendingOnly = await body(await f.call(f.platform, statement + '?repricing_status=pending&limit=2'));
    expect(pendingOnly.total).toBe(4);
    expect(pendingOnly.items).toHaveLength(2);
    expect(pendingOnly.next_cursor).toBeTruthy();
    const prior = await body(await f.call(f.platform, `${batchPath}/${first.id}?q=req_2`));
    expect(prior).toMatchObject({ batch: { id: first.id }, total: 1, items: [{ id: 'dev_lin/2', recomputed_milli: 243, actions: ['read'] }] });
    const second = await body(await f.call(f.platform, batchPath, { ...draft, prices: [] }, 'audit-2'));
    expect(second).toMatchObject({ revision: 2, usage_count: 6, pending_count: 6, old_attributable_milli: 64 });
    expect(await body(await f.call(f.platform, `${batchPath}/${first.id}?q=req_2`))).toEqual(prior);
    expect((await body(await f.call(f.platform, statement + '?q=req_2'))).items[0].repricing).toMatchObject({
      batch_revision: 2, status: 'pending', reason_code: 'missing_price', recomputed_milli: null,
    });
    expect(db.all('SELECT id,amount_milli FROM ledger')).toEqual([{ id: 'led_old', amount_milli: 64 }]);
    expect(db.get<{ total: number }>("SELECT count(*) total FROM audit WHERE action='commerce.repricing.publish'")?.total).toBe(2);
  } finally { await f.close(); }
});

test('long-context threshold uses disjoint input axes and cache duration estimates remain explicit', async () => {
  const f = await setup();
  const statement = path(f), batchPath = statement + '/repricing';
  try {
    await publishInputs(f);
    await f.store.system.write(sql => sql.run("UPDATE model_identity_revisions SET maker_id='openai' WHERE model_id='mdl_m'"));
    const db = f.store.tenant(f.tenantId);
    await db.write(sql => {
      for (const [seq, cached] of [[1, 71900], [2, 71901]] as const) {
        sql.run(`INSERT INTO usage(device_id,seq,request_id,provider_id,model_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
          status,at,complete,settlement_status) VALUES ('dev_lin',?,?,'prv_a','mdl_m',200000,170,?,100,'ok',?,1,'pending')`, [seq, 'req_' + seq, cached, minutes(-3)]);
      }
    });
    const draft = { through: minutes(-1), reason: 'Historical tiers', prices: [{ ...rule, cache_write_duration: '12h',
      long_context: { input_tokens_gt: 272_000,
        rate_multiplier_ppm: { input: 2_000_000, output: 1_500_000, cache_read: 2_000_000, cache_write: 2_000_000 }, basis_note: 'Above 272K' } }] };
    expect((await f.call(f.platform, batchPath, draft, 'long-repricing')).status).toBe(201);
    const { items } = await body(await f.call(f.platform, statement));
    const [long, short] = items;
    expect(long.repricing).toMatchObject({ status: 'estimated', reason_code: 'cache_write_duration_assumed',
      rates: { input_milli_per_mtok: 14_000, output_milli_per_mtok: 21_000, cache_read_milli_per_mtok: 7000, cache_write_milli_per_mtok: 14_000 },
      sale_basis: { cache_write_duration: '12h', context_tier: 'long', basis_note: 'Official standard tier · Above 272K' } });
    expect(short.repricing).toMatchObject({ status: 'estimated', rates: { input_milli_per_mtok: 7000, output_milli_per_mtok: 14_000 },
      sale_basis: { cache_write_duration: '12h', basis_note: rule.basis_note } });
    expect(short.repricing.sale_basis).not.toHaveProperty('context_tier');

    await f.store.system.write(sql => sql.run("UPDATE model_identity_revisions SET maker_id='anthropic' WHERE model_id='mdl_m'"));
    const wrongDuration = await f.call(f.platform, batchPath + '/preview', { ...draft, prices: [rule] });
    expect(wrongDuration.status).toBe(422);
    expect(await body(wrongDuration)).toMatchObject({ error: { detail: { reason: 'one_hour_cache_write_price_required' } } });
    expect((await f.call(f.platform, anchorPath, { ...anchor, expected_revision: 1, valid_from: minutes(-15),
      prices: { ...anchor.prices, cache_write: '4000000' } }, 'claude-anchor')).status).toBe(201);
    expect((await f.call(f.platform, batchPath, { ...draft, prices: [{ ...rule, anchor_revision: 2 }] }, 'claude-batch')).status).toBe(201);
    expect((await body(await f.call(f.platform, statement))).items[0].repricing).toMatchObject({ status: 'estimated',
      rates: { cache_write_milli_per_mtok: 14_000 }, sale_basis: { cache_write_duration: '1h' } });
  } finally { await f.close(); }
});
