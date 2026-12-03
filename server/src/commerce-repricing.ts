import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { deriveSalesPrice } from './anchor-sales';
import { ApiError, field, invalid, json, operation } from './api';
import { isTenantId } from './auth';
import { rateKeys, rows, type ModelRate } from './commerce-data';
import { attributedUsage, type StatementAttribution } from './commerce-statement';
import { iso } from './credentials';
import { enumField, int, pagination, platformActor, type ManagementOptions } from './management';
import { priceDimensions, readOfficialPrice, type PriceDimension } from './model-pricing';
import { digest, routeId, strictObject, utcTime } from './routing-http';
import { salesCostMilli, type RoutingTokenUsage } from './routing-money';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;
type Usage = RoutingTokenUsage & StatementAttribution & {
  device_id: string; seq: number; request_id: string; at: string; model_id: string;
  provider_id: string | null; settlement_id: string | null;
};
type LongContext = { input_tokens_gt: number; rate_multiplier_ppm: Record<PriceDimension, number>; basis_note: string | null };
type RuleDraft = { model_id: string; provider_id: string; anchor_revision: number; fx_revision: number | null;
  discount_ppm: number; basis_note: string | null; long_context: LongContext | null; cache_write_duration: '12h' | null };
type Draft = { through: string; reason: string; prices: RuleDraft[] };
type Rule = Omit<RuleDraft, 'cache_write_duration'> & { rates: ModelRate; long_rates: ModelRate | null; cache_write_duration: '1h' | '12h' | null;
  pricing_url: string; model_reference: string };
type Basis = {
  anchor_revision: number | null; fx_revision: number | null; pricing: 'official_anchor' | 'highest_known';
  basis_note: string | null; pricing_url: string | null; model_reference: string | null;
  cache_write_duration?: '1h' | '12h'; context_tier?: 'long';
};
type Status = 'recomputed' | 'estimated' | 'pending';
type Outcome = { status: Status; reason_code: string | null; original_charged_milli: number | null;
  recomputed_milli: number | null; rates: ModelRate | null; sale_basis: Basis | null };
type Batch = { id: string; revision: number; through: string; reason: string; summary_json: string; published_at: string };
type Snapshot = Omit<Outcome, 'rates' | 'sale_basis'> & RoutingTokenUsage & {
  id: string; request_id: string; model_id: string; at: string; rates_json: string | null; sale_basis_json: string | null;
};

const listActions = ['preview_repricing', 'publish_repricing'];
const tokenKeys = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const;
const batchFields = 'id,revision,through,reason,summary_json,published_at';
const pageSize = 512;

function basisNote(value: unknown) { return value == null ? null : field(value, 'basis_note', 240).trim(); }

function longContext(value: unknown): LongContext | null {
  if (value == null) return null;
  const rule = strictObject(value, 'long_context', ['input_tokens_gt', 'rate_multiplier_ppm', 'basis_note']);
  const multipliers = strictObject(rule.rate_multiplier_ppm, 'rate_multiplier_ppm', priceDimensions);
  return { input_tokens_gt: int(rule.input_tokens_gt, 'input_tokens_gt'), basis_note: basisNote(rule.basis_note),
    rate_multiplier_ppm: Object.fromEntries(priceDimensions.map(dimension => [dimension, int(multipliers[dimension], dimension, 1)])) as LongContext['rate_multiplier_ppm'] };
}

function parse(body: Record<string, unknown>, at: string): Draft {
  strictObject(body, 'body', ['through', 'reason', 'prices']);
  const through = utcTime(body.through, 'through');
  if (through > at) invalid('through');
  return { through, reason: field(body.reason, 'reason', 500).trim(), prices: rows(body.prices, 'prices', raw => {
    const p = strictObject(raw, 'prices', ['model_id', 'provider_id', 'anchor_revision', 'fx_revision', 'discount_ppm', 'basis_note', 'long_context', 'cache_write_duration']);
    return { model_id: routeId(p.model_id, 'model_id'), provider_id: routeId(p.provider_id, 'provider_id'),
      anchor_revision: int(p.anchor_revision, 'anchor_revision', 1), fx_revision: p.fx_revision === null ? null : int(p.fx_revision, 'fx_revision', 1),
      discount_ppm: int(p.discount_ppm, 'discount_ppm', 0, 1_000_000), basis_note: basisNote(p.basis_note), long_context: longContext(p.long_context),
      cache_write_duration: p.cache_write_duration == null ? null : enumField(p.cache_write_duration, 'cache_write_duration', ['12h'] as const) };
  }, p => `${p.model_id}/${p.provider_id}`).sort((a, b) =>
    a.model_id.localeCompare(b.model_id) || a.provider_id.localeCompare(b.provider_id)) };
}

function resolveRules(sql: Reader, draft: Draft, at: string) {
  const byModel = new Map<string, Rule[]>();
  for (const rule of draft.prices) {
    const identity = sql.get<{ maker_id: string }>(`SELECT i.maker_id FROM models m JOIN model_identity_revisions i
      ON i.model_id=m.id AND i.identity_revision=m.current_identity_revision WHERE m.id=? AND (m.provider_id=? OR EXISTS (
        SELECT 1 FROM model_discovery_matches mt JOIN model_deployments d ON d.deployment_id=mt.deployment_id
        WHERE mt.model_id=m.id AND mt.identity_revision=i.identity_revision AND mt.status='accepted' AND d.provider_id=?))`,
      [rule.model_id, rule.provider_id, rule.provider_id]);
    if (!identity) throw new ApiError('invalid', { fields: ['prices'], model_id: rule.model_id, reason: 'unverified_model_provider' });
    const native = readOfficialPrice(sql, rule.model_id, rule.anchor_revision);
    if (!native) invalid('anchor_revision');
    const maker = identity.maker_id.toLowerCase();
    const claude = maker === 'anthropic';
    if (rule.cache_write_duration && maker !== 'openai') invalid('cache_write_duration');
    if (claude && (!native.prices.input || !native.prices.cache_write || BigInt(native.prices.cache_write) !== 2n * BigInt(native.prices.input))) {
      throw new ApiError('invalid', { fields: ['anchor_revision'], model_id: rule.model_id, reason: 'one_hour_cache_write_price_required' });
    }
    const priceDraft = { ...rule, input_price_mode: 'exact' };
    const rates = deriveSalesPrice(sql, rule.model_id, priceDraft, at, true).calculated_rates;
    const long_rates = rule.long_context
      ? deriveSalesPrice(sql, rule.model_id, priceDraft, at, true, rule.long_context.rate_multiplier_ppm).calculated_rates : null;
    const prepared: Rule = { ...rule, rates, long_rates, pricing_url: native.pricing_url, model_reference: native.model_reference,
      cache_write_duration: claude ? '1h' : rule.cache_write_duration };
    const group = byModel.get(rule.model_id);
    if (group) group.push(prepared);
    else byModel.set(rule.model_id, [prepared]);
  }
  return byModel;
}

function rateBasis(group: Rule[], pricing: Basis['pricing'], row: Usage) {
  const totalInput = BigInt(row.input_tokens) + BigInt(row.cache_read_tokens) + BigInt(row.cache_write_tokens);
  const comparable = group.map(rule => {
    const long = rule.long_context !== null && totalInput > BigInt(rule.long_context.input_tokens_gt);
    return { rule, rates: long ? rule.long_rates! : rule.rates, context_note: long ? rule.long_context?.basis_note : null, long };
  });
  const winners = rateKeys.map(key => comparable.reduce((a, b) => a.rates[key] >= b.rates[key] ? a : b));
  const rates = Object.fromEntries(rateKeys.map((key, i) => [key, winners[i]!.rates[key]])) as ModelRate;
  const first = winners[0]!.rule;
  const sameAnchor = winners.every(({ rule }) => rule.anchor_revision === first.anchor_revision);
  const sameFx = sameAnchor && winners.every(({ rule }) => rule.fx_revision === first.fx_revision);
  const notes = [...new Set(winners.flatMap(({ rule, context_note }) => [rule.basis_note, context_note]).filter(Boolean))];
  const cacheDuration = winners[3]?.rule.cache_write_duration;
  const basis: Basis = { pricing, anchor_revision: sameAnchor ? first.anchor_revision : null,
    fx_revision: sameFx ? first.fx_revision : null, basis_note: notes.length ? notes.join(' · ') : null,
    pricing_url: sameAnchor ? first.pricing_url : null, model_reference: sameAnchor ? first.model_reference : null,
    ...(cacheDuration && { cache_write_duration: cacheDuration }),
    ...(winners.some(winner => winner.long) && { context_tier: 'long' }) };
  return { rates, basis };
}

function outcome(row: Usage, original: number | null, priceRules: Map<string, Rule[]>, knownModels: Set<string>, knownProviders: Set<string>): Outcome {
  const pending = (reason_code: string): Outcome => ({ status: 'pending', reason_code, original_charged_milli: original,
    recomputed_milli: null, rates: null, sale_basis: null });
  if (!row.complete || tokenKeys.some(key => !Number.isSafeInteger(row[key]) || row[key] < 0)) {
    return pending('incomplete_usage');
  }
  if (!knownModels.has(row.model_id)) return pending('missing_model');
  if (row.provider_id && !knownProviders.has(row.provider_id)) return pending('provider_unknown');
  const group = priceRules.get(row.model_id);
  const comparable = row.provider_id ? group?.filter(rule => rule.provider_id === row.provider_id) : group;
  if (!comparable?.length) return pending('missing_price');

  const { rates, basis } = rateBasis(comparable, row.provider_id ? 'official_anchor' : 'highest_known', row);
  const reason = !row.provider_id ? 'highest_known_rates' : row.cache_write_tokens && basis.cache_write_duration ? 'cache_write_duration_assumed' : null;
  try {
    return { status: reason ? 'estimated' : 'recomputed', reason_code: reason,
      original_charged_milli: original, recomputed_milli: salesCostMilli(row, rates), rates, sale_basis: basis };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return pending('pricing_overflow');
  }
}

function calculate(sql: Reader, system: Reader, through: string, prices: Map<string, Rule[]>, save?: (row: Usage, result: Outcome) => void) {
  const knownModels = new Set(system.all<{ id: string }>('SELECT id FROM models').map(row => row.id));
  const knownProviders = new Set(system.all<{ id: string }>('SELECT id FROM providers').map(row => row.id));
  const by_status: Record<Status, number> = { recomputed: 0, estimated: 0, pending: 0 };
  const pending_reasons: Record<string, number> = {};
  const verifiedLeases = new Map<string, boolean>();
  let usage_count = 0, old_attributable_rows = 0, delta_comparable_rows = 0;
  let old = 0n, recomputed = 0n, delta = 0n;
  let device = '', seq = 0;
  while (true) {
    const page = sql.all<Usage>(`SELECT u.device_id,u.seq,u.request_id,u.at,u.model_id,u.provider_id,u.input_tokens,u.output_tokens,
      u.cache_read_tokens,u.cache_write_tokens,u.complete,u.cost_milli,u.lease_id,l.status lease_status,l.used_milli,
      (r.rate_version_id IS NOT NULL) exact_route,
      (SELECT id FROM ledger WHERE lease_id=u.lease_id AND kind='settle' ORDER BY at,id LIMIT 1) settlement_id
      FROM usage u LEFT JOIN leases l ON l.id=u.lease_id LEFT JOIN route_runtime_usage r ON r.device_id=u.device_id AND r.seq=u.seq
      WHERE (u.device_id,u.seq)>(?,?) AND u.at<=? ORDER BY u.device_id,u.seq LIMIT ?`, [device, seq, through, pageSize]);
    if (!page.length) break;
    for (const row of page) {
      const measured = row.cost_milli;
      const original = measured !== null && Number.isSafeInteger(measured) && measured >= 0 &&
        (row.settlement_id !== null || measured === 0) && attributedUsage(sql, row, verifiedLeases) ? measured : null;
      const result = outcome(row, original, prices, knownModels, knownProviders);
      usage_count += 1;
      by_status[result.status] += 1;
      if (result.status === 'pending' && result.reason_code) pending_reasons[result.reason_code] = (pending_reasons[result.reason_code] ?? 0) + 1;
      if (original !== null) { old_attributable_rows += 1; old += BigInt(original); }
      if (result.recomputed_milli !== null) {
        recomputed += BigInt(result.recomputed_milli);
        if (original !== null) { delta_comparable_rows += 1; delta += BigInt(result.recomputed_milli) - BigInt(original); }
      }
      save?.(row, result);
    }
    ({ device_id: device, seq } = page[page.length - 1]!);
  }
  return { usage_count, repriced_count: by_status.recomputed + by_status.estimated, pending_count: by_status.pending,
    old_attributable_rows, old_attributable_milli: int(Number(old), 'old_attributable_milli'),
    repriced_milli: int(Number(recomputed), 'repriced_milli'), delta_comparable_rows,
    delta_comparable_milli: int(Number(delta), 'delta_comparable_milli', -Number.MAX_SAFE_INTEGER), by_status, pending_reasons };
}

function snapshot(sql: Transaction, revision: number, row: Usage, value: Outcome) {
  sql.run(`INSERT INTO commerce_repricing_rows (batch_revision,device_id,seq,request_id,model_id,at,input_tokens,output_tokens,
    cache_read_tokens,cache_write_tokens,status,reason_code,original_charged_milli,recomputed_milli,rates_json,sale_basis_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [revision, row.device_id, row.seq, row.request_id, row.model_id, row.at, row.input_tokens,
    row.output_tokens, row.cache_read_tokens, row.cache_write_tokens, value.status, value.reason_code, value.original_charged_milli,
    value.recomputed_milli, value.rates === null ? null : JSON.stringify(value.rates), value.sale_basis === null ? null : JSON.stringify(value.sale_basis)]);
}

function view({ summary_json, ...batch }: Batch) {
  return { ...batch, ...JSON.parse(summary_json) as ReturnType<typeof calculate>, actions: ['read'] };
}

export function commerceRepricingRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const path = '/v1/platform/commerce/tenants/:tenant_id/statement/repricing';
  function tenant(c: Context) {
    const now = opts.now();
    const actor = platformActor(store, c, now);
    const id = c.req.param('tenant_id') ?? '';
    if (!isTenantId(id) || !store.system.get('SELECT 1 FROM tenants WHERE id=?', [id])) throw new ApiError('not_found');
    return { sql: store.tenant(id), now, actor, at: iso(now) };
  }

  app.post(path + '/preview', async c => {
    const { sql, at } = tenant(c);
    const draft = parse(await json(c), at);
    const rules = resolveRules(store.system, draft, at);
    return c.json({ through: draft.through, reason: draft.reason, ...calculate(sql, store.system, draft.through, rules), actions: ['publish_repricing'] });
  });

  app.post(path, async c => {
    const { sql, now, actor, at } = tenant(c);
    const draft = parse(await json(c), at);
    const key = operation(c, opts.codeSecret, now, actor).key;
    if (!key) invalid('Idempotency-Key');
    const requestDigest = digest(draft);
    return sql.write(tx => {
      platformActor(store, c, opts.now());
      const cached = tx.get<Batch & { request_digest: string }>(`SELECT ${batchFields},request_digest FROM commerce_repricing_batches
        WHERE published_by=? AND request_key=?`, [actor, key]);
      if (cached) {
        const { request_digest, ...result } = cached;
        if (request_digest !== requestDigest) throw new ApiError('conflict');
        return c.json(view(result), 201);
      }
      const rules = resolveRules(store.system, draft, at);
      const id = 'crp_' + ulid(now);
      const revision = (tx.get<{ revision: number | null }>('SELECT max(revision) revision FROM commerce_repricing_batches')?.revision ?? 0) + 1;
      const summary = calculate(tx, store.system, draft.through, rules, (row, result) => snapshot(tx, revision, row, result));
      tx.run(`INSERT INTO commerce_repricing_batches (id,revision,through,reason,rules_json,summary_json,published_by,published_at,request_key,request_digest)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, [id, revision, draft.through, draft.reason, JSON.stringify([...rules.values()].flat()),
        JSON.stringify(summary), actor, at, key, requestDigest]);
      tx.run('INSERT INTO audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
        ['aud_' + ulid(now), actor, 'commerce.repricing.publish', id, JSON.stringify({ revision, through: draft.through, usage_count: summary.usage_count }), at]);
      return c.json({ id, revision, through: draft.through, reason: draft.reason, published_at: at, ...summary, actions: ['read'] }, 201);
    });
  });

  app.get(path, c => {
    const { sql } = tenant(c);
    const page = pagination(c);
    const where = `FROM commerce_repricing_batches WHERE instr(lower(id || ' ' || reason),lower(?))>0`;
    const total = sql.get<{ total: number }>(`SELECT count(*) total ${where}`, [page.query])!.total;
    const batches = sql.all<Batch>(`SELECT ${batchFields} ${where} ORDER BY revision DESC LIMIT ? OFFSET ?`, [page.query, page.limit, page.offset]);
    return c.json(page.page(batches.map(view), total, listActions));
  });

  app.get(path + '/:batch_id', c => {
    const { sql } = tenant(c);
    const batch = sql.get<Batch>(`SELECT ${batchFields} FROM commerce_repricing_batches WHERE id=?`, [c.req.param('batch_id') ?? '']);
    if (!batch) throw new ApiError('not_found');
    const page = pagination(c);
    const where = `FROM commerce_repricing_rows WHERE batch_revision=? AND instr(lower(request_id || ' ' || model_id),lower(?))>0`;
    const total = sql.get<{ total: number }>(`SELECT count(*) total ${where}`, [batch.revision, page.query])!.total;
    const results = sql.all<Snapshot>(`SELECT device_id||'/'||seq id,request_id,model_id,at,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
      status,reason_code,original_charged_milli,recomputed_milli,rates_json,sale_basis_json ${where}
      ORDER BY device_id,seq LIMIT ? OFFSET ?`, [batch.revision, page.query, page.limit, page.offset]);
    return c.json({ batch: view(batch), ...page.page(results.map(({ rates_json, sale_basis_json, ...row }) => ({ ...row,
      rates: rates_json ? JSON.parse(rates_json) : null, sale_basis: sale_basis_json ? JSON.parse(sale_basis_json) : null,
      delta_milli: row.recomputed_milli === null || row.original_charged_milli === null ? null : row.recomputed_milli - row.original_charged_milli,
      actions: ['read'],
    })), total, ['read']) });
  });
}
