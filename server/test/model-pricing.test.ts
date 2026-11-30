import { expect, test } from 'bun:test';
import { effectiveModelConfig } from '../src/edge-config';
import { body, clock, minutes, setup } from './routing-fixture';

const anchorPath = '/models/mdl_m/official-prices';
const channelPath = '/providers/prv_a/accounts/acct_a/procurement-default';
const overridePath = '/deployments/dep_a/procurement-override';
const quotes = '/deployments/dep_a/quotes';
const anchor = {
  expected_revision: 0, model_identity_revision: 1, model_reference: 'maker-model-20261121',
  source_url: 'https://maker.example.test/models/m', pricing_url: 'https://maker.example.test/prices', currency: 'USD',
  prices: { input: '8000000', output: '20000000', cache_read: '0', cache_write: null }, valid_from: minutes(-40),
};

test('official native price history binds to the current identity and distinguishes a free axis from missing evidence', async () => {
  const f = await setup();
  try {
    expect((await f.call(f.tenant, anchorPath)).status).toBe(403);
    expect((await f.call(f.platform, anchorPath, anchor)).status).toBe(422);
    expect((await f.call(f.platform, anchorPath, { ...anchor, model_identity_revision: 2 }, 'bad-id')).status).toBe(409);
    expect((await f.call(f.platform, anchorPath, { ...anchor, pricing_url: 'http://maker.example.test/prices' }, 'bad-url')).status).toBe(422);
    const published = await f.call(f.platform, anchorPath, anchor, 'anchor-1');
    expect(published.status).toBe(201);
    const prior = await body(published);
    expect(prior).toMatchObject({ revision: 1, currency: 'USD', prices: anchor.prices, model_identity_revision: 1 });
    expect(await body(await f.call(f.platform, anchorPath, anchor, 'anchor-1'))).toEqual(prior);
    expect((await f.call(f.platform, anchorPath, { ...anchor, model_reference: 'changed' }, 'anchor-1')).status).toBe(409);
    const second = { ...anchor, expected_revision: 1, prices: { ...anchor.prices, input: '9000000' },
      valid_from: minutes(-5), valid_until: minutes(10) };
    expect((await f.call(f.platform, anchorPath, second, 'anchor-2')).status).toBe(201);
    expect(await body(await f.call(f.platform, anchorPath + '?as_of=' + encodeURIComponent(minutes(-10)))))
      .toMatchObject({ head_revision: 2, applicable: { revision: 1, prices: anchor.prices } });
    expect(await body(await f.call(f.platform, anchorPath + '?as_of=' + encodeURIComponent(minutes(10)))))
      .toMatchObject({ head_revision: 2, applicable: null, applicable_reason: 'official_price_expired' });
    expect(await body(await f.call(f.platform, anchorPath + '/1'))).toEqual(prior);
  } finally { await f.close(); }
});

test('contract prices freeze the exact FX and change only the input rate when an integer price is chosen', async () => {
  const f = await setup();
  try {
    const write = (path: string, payload: object, key?: string) => f.call(f.platform, path, payload, key);
    const fx = { base_currency: 'USD', quote_currency: 'CNY', expected_fx_revision: 0, rate_numerator: '15', rate_denominator: '2',
      observed_at: minutes(-30), valid_from: minutes(-30), valid_until: minutes(60), source: { kind: 'manual' }, reason: '签约折算' };
    expect((await write('/procurement/fx-rates', fx, 'sales-fx-1')).status).toBe(201);
    expect((await write(anchorPath, { ...anchor, prices: { ...anchor.prices, input: '8100000', cache_write: '3000000' } }, 'sales-anchor')).status).toBe(201);
    const draft = { model_id: 'mdl_m', discount_ppm: 800_000, input_price_mode: 'exact' };
    const previewPath = '/commerce/model-prices/preview';
    const exact = await body(await write(previewPath, draft));
    const rates = { input_milli_per_mtok: 48_600, output_milli_per_mtok: 120_000, cache_read_milli_per_mtok: 0, cache_write_milli_per_mtok: 18_000 };
    expect(exact).toMatchObject({ ...rates, calculated_rates: rates, input_tier_erasers: 49, anchor_currency: 'USD',
      anchor_pricing: { anchor_revision: 1, fx_revision: 1, input_price_erasers: null } });
    const integer = await body(await write(previewPath, { ...draft, input_price_mode: 'integer' }));
    expect(integer).toMatchObject({ ...rates, input_milli_per_mtok: 49_000, calculated_rates: rates,
      anchor_pricing: { input_price_mode: 'integer', input_price_erasers: 49 } });
    expect((await write('/procurement/fx-rates', { ...fx, expected_fx_revision: 1, rate_numerator: '8', rate_denominator: '1',
      valid_from: minutes(-1), observed_at: minutes(-1) }, 'sales-fx-2')).status).toBe(201);
    expect(await body(await write(previewPath, draft))).toMatchObject({ input_milli_per_mtok: 51_840, anchor_pricing: { fx_revision: 2 } });
    const planDraft = { name: '正式成交', expected_version: 0,
      terms: { model_prices: [{ model_id: draft.model_id, anchor_pricing: integer.anchor_pricing }] } };
    const created = await write('/commerce/plans', planDraft, 'sales-plan');
    expect(created.status).toBe(201);
    const plan = await body(created);
    expect(plan.terms.model_prices[0]).toMatchObject({ ...rates, input_milli_per_mtok: 49_000, anchor_pricing: { fx_revision: 1 } });
    await f.store.system.write(sql => sql.run('DELETE FROM rates WHERE model_id=?', [draft.model_id]));
    const config = effectiveModelConfig(f.store, { allowed_models_json: '["mdl_m"]', lease_budget_milli: 2000, commerce_plan_id: plan.id }, clock);
    expect(config.rates).toMatchObject([{ ...rates, input_milli_per_mtok: 49_000 }]);
    await f.store.system.write(sql => sql.run('UPDATE models SET current_identity_revision=NULL WHERE id=?', [draft.model_id]));
    const changed = await write('/commerce/plans', planDraft, 'new-identity');
    expect(changed.status).toBe(409);
    expect(await body(changed)).toMatchObject({ error: { detail: { reason: 'official_price_identity_changed' } } });
  } finally { await f.close(); }
});

test('derived quotes combine absolute and ratio exceptions with channel defaults and freeze exact price and FX references', async () => {
  const f = await setup();
  try {
    expect(await body(await f.call(f.platform, channelPath))).toMatchObject({ revision: 0,
      multiplier_ppm: { input: 1_000_000, output: 1_000_000, cache_read: 1_000_000, cache_write: 1_000_000 }, currency: null });
    expect(await body(await f.call(f.platform, quotes))).toMatchObject({
      eligible_models: [{ model_id: 'mdl_m', model_identity_revision: 1, display_name: 'DeepSeek V4.1 Flash' }],
    });
    expect((await f.call(f.platform, anchorPath, anchor, 'anchor')).status).toBe(201);
    const channel = { expected_revision: 0, currency: 'CNY',
      multiplier_ppm: { input: 400_000, output: 600_000, cache_read: 100_000, cache_write: 500_000 } };
    expect((await f.call(f.platform, channelPath, channel, 'channel', 'PUT')).status).toBe(200);
    const overrides = { expected_revision: 0, deployment_revision: 3, overrides: {
      input: { kind: 'absolute', rate_micro: '1250000', currency: 'CNY' }, output: { kind: 'ratio', ratio_ppm: 500_000 },
    } };
    expect((await f.call(f.platform, overridePath, overrides, 'override', 'PUT')).status).toBe(200);
    const draft = { deployment_revision: 3, expected_quote_revision: 0, valid_from: minutes(-15), reason: '试算采购价' };
    const preview = async () => body(await f.call(f.platform, quotes + '/derive/preview', draft));
    expect(await preview()).toMatchObject({ currency: 'CNY', actions: [], blocking: [
      { dimension: 'output', code: 'missing_fx' }, { dimension: 'cache_read', code: 'missing_fx' },
      { dimension: 'cache_write', code: 'missing_official_dimension' },
    ] });
    expect((await f.call(f.platform, '/procurement/fx-rates', { base_currency: 'USD', quote_currency: 'CNY', expected_fx_revision: 0,
      rate_numerator: '15', rate_denominator: '2', observed_at: minutes(-35), valid_from: minutes(-30), valid_until: minutes(25),
      source: { kind: 'manual' }, reason: '验收汇率' }, 'fx')).status).toBe(201);
    const repaired = { ...overrides, expected_revision: 1, overrides: { ...overrides.overrides,
      cache_write: { kind: 'absolute', rate_micro: '3000000', currency: 'USD' } } };
    expect((await f.call(f.platform, overridePath, repaired, 'override-2', 'PUT')).status).toBe(200);
    const prepared = await preview();
    expect(prepared).toMatchObject({ currency: 'CNY', blocking: [], actions: ['publish_derived_quote'], items: [
      { dimension: 'input', rate_micro: '1250000', unit: 'token', quantity_basis: 1_000_000 },
      { dimension: 'output', rate_micro: '75000000' }, { dimension: 'cache_read', rate_micro: '0' }, { dimension: 'cache_write', rate_micro: '22500000' },
    ], derivation: { model_id: 'mdl_m', official_price: { revision: 1, currency: 'USD' }, channel_default: { revision: 1 },
      deployment_override_revision: 2, dimensions: [
        { dimension: 'input', source: 'absolute', fx: null },
        { dimension: 'output', source: 'model_ratio', fx: { from: { currency: 'USD', revision: 1 } } },
        { dimension: 'cache_read', source: 'channel_default', multiplier_ppm: 100_000 }, { dimension: 'cache_write', source: 'absolute' },
      ] } });
    const publish = (preview_basis: string, key: string) => f.call(f.platform, quotes + '/derive/publish', { ...draft, preview_basis }, key);
    expect((await f.call(f.platform, channelPath, { ...channel, expected_revision: 1, multiplier_ppm: 300_000 }, 'channel-2', 'PUT')).status).toBe(200);
    expect((await publish(prepared.preview_basis, 'stale')).status).toBe(409);
    const updated = await preview();
    const published = await publish(updated.preview_basis, 'derived');
    expect(published.status).toBe(201);
    const quote = await body(published);
    expect(quote).toMatchObject({ quote_revision: 1, source: { kind: 'derived' }, items: prepared.items, derivation: updated.derivation });
    expect(await body(await publish(updated.preview_basis, 'derived'))).toEqual(quote);
    const { lookup_until, superseded_from, ...exact } = await body(await f.call(f.platform, `${quotes}/${quote.quote_id}/revisions/1`));
    expect(exact).toEqual(quote);
    expect((await body(await f.call(f.platform, '/models/mdl_m/channel-pricing'))).pool[0]).toMatchObject({
      quote: { quote_id: quote.quote_id, quote_revision: 1, derivation: updated.derivation }, quote_reason: null,
      purchase_rules: { input: { source: 'absolute', rate_micro: '1250000', currency: 'CNY', multiplier_ppm: null },
        output: { source: 'model_ratio', multiplier_ppm: 500_000 }, cache_read: { source: 'channel_default', multiplier_ppm: 300_000 } },
    });
    expect(f.configChanges()).toBe(0);
  } finally { await f.close(); }
});

test('the Master model price view distinguishes the exact legacy origin from the manifest pool', async () => {
  const f = await setup();
  try {
    const model = '/models/mdl_m/channel-pricing';
    await f.store.system.write(sql => {
      sql.run(`INSERT INTO provider_channel_defaults(provider_id,account_id,endpoint_id,credential_scope) VALUES ('prv_a','acct_a','ep_a','fixture')`);
      sql.run(`INSERT INTO model_pool_deployments(model_id,pool_revision,deployment_id,deployment_revision,approved_match_id,priority,evidence_ids_json)
        VALUES ('mdl_m',6,'dep_b',2,'mt_b',20,'["ev_b"]')`);
    });
    expect((await f.call(f.tenant, model)).status).toBe(403);
    expect((await f.call(f.outsider, model)).status).toBe(403);
    expect((await f.call(f.platform, '/models/missing/channel-pricing')).status).toBe(404);
    expect((await f.call(f.platform, model + '?pool_revision=5')).status).toBe(404);
    const setDefault = (path: string, multiplier_ppm: number, key: string) =>
      f.call(f.platform, path, { expected_revision: 0, currency: null, multiplier_ppm }, key, 'PUT');
    expect((await setDefault(channelPath, 75100, 'channel-a')).status).toBe(200);
    expect((await setDefault('/providers/prv_b/accounts/acct_b/procurement-default', 250000, 'channel-b')).status).toBe(200);
    expect((await f.call(f.platform, '/deployments/dep_b/procurement-override', { expected_revision: 0, deployment_revision: 2,
      overrides: { input: { kind: 'ratio', ratio_ppm: 180000 }, output: null, cache_read: null, cache_write: null } }, 'model-b', 'PUT')).status).toBe(200);
    const result = await body(await f.call(f.platform, model + '?pool_revision=6'));
    expect(result).toMatchObject({ model_id: 'mdl_m', pool_revision: 6, legacy: {
      provider_id: 'prv_a', account_id: 'acct_a', raw_model: 'vendor-a/m-20261121', deployment_id: 'dep_a', deployment_match: 'exact',
      account_default: { revision: 1, multiplier_ppm: { input: 75100 } }, purchase_rules: { input: { source: 'channel_default', multiplier_ppm: 75100 } },
      quote: null, quote_reason: 'missing_quote',
    }, pool: [
      { provider_id: 'prv_a', deployment_id: 'dep_a', deployment_revision: 3, eligible: true, priority: 10 },
      { provider_id: 'prv_b', account_id: 'acct_b', deployment_id: 'dep_b', deployment_revision: 2, eligible: true, priority: 20,
        account_default: { revision: 1, multiplier_ppm: { input: 250000 } }, purchase_rules: { input: { source: 'model_ratio', multiplier_ppm: 180000 },
          output: { source: 'channel_default', multiplier_ppm: 250000 } } },
    ] });
    await f.store.system.write(sql => sql.run(`UPDATE models SET upstream_name='different-legacy-model' WHERE id='mdl_m'`));
    expect(await body(await f.call(f.platform, model))).toMatchObject({ legacy: { deployment_match: 'missing', deployment_id: null,
      provider_id: 'prv_a', account_default: { multiplier_ppm: { input: 75100 } }, quote: null }, pool: result.pool });
  } finally { await f.close(); }
});
