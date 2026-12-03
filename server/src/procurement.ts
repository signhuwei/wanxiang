import type { Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { hmac, iso } from './credentials';
import { int, platformActor, type ManagementOptions } from './management';
import { assessMember, currentIdentity, headRevision, poolMembers } from './model-pool';
import { applicableOfficialPrice, priceDimensions, procurementDeployment, purchaseRules, readProcurementDefault, readProcurementOverride,
  unitMultiplierPpm, type PriceDimension } from './model-pricing';
import { boundPage, canonical, conflict, currencyCode, decimalText, queryValue, replay, requirePlatformAdmin, routeId, strictObject, utcTime } from './routing-http';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;
export const quoteDimensions = ['input', 'output', 'cache_read', 'cache_write', 'request'] as const;
type Dimension = typeof quoteDimensions[number];
export type QuoteItem = { dimension: Dimension; rate_micro: string; quantity_basis: number; unit: 'token' | 'request' };
type QuoteRow = { quote_id: string; quote_revision: number; deployment_id: string; deployment_revision: number; provider_id: string;
  account_id: string; currency: string; tariff_scope_kind: string; valid_from: string; valid_until: string | null; source_kind: string;
  source_reference: string | null; reason: string; published_by: string; published_at: string };
type FxRow = { base_currency: string; quote_currency: string; fx_revision: number; rate_numerator: string; rate_denominator: string;
  observed_at: string; valid_from: string; valid_until: string; source_kind: string; source_reference: string | null; reason: string;
  published_by: string; published_at: string };

/** Lookup end of a version: its own validity or the next later start, whichever comes first. */
const lookupUntil = (validUntil: string | null, nextFrom: string | null) =>
  validUntil === null ? nextFrom : nextFrom === null ? validUntil : (nextFrom < validUntil ? nextFrom : validUntil);

function source(body: unknown) {
  const row = strictObject(body, 'source', ['kind', 'reference']);
  if (row.kind !== 'manual') invalid('source.kind');
  return { kind: 'manual' as const, reference: row.reference === undefined || row.reference === null ? null : field(row.reference, 'source.reference', 200) };
}

function parseItems(value: unknown): QuoteItem[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > quoteDimensions.length) invalid('items');
  const items = value.map((raw, i) => {
    const row = strictObject(raw, `items[${i}]`, ['dimension', 'rate_micro', 'quantity_basis', 'unit']);
    if (typeof row.dimension !== 'string' || !(quoteDimensions as readonly string[]).includes(row.dimension)) invalid(`items[${i}].dimension`);
    const dimension = row.dimension as Dimension;
    const unit = row.unit;
    if (unit !== (dimension === 'request' ? 'request' : 'token')) invalid(`items[${i}].unit`);
    return { dimension, rate_micro: decimalText(row.rate_micro, `items[${i}].rate_micro`),
      quantity_basis: int(row.quantity_basis, `items[${i}].quantity_basis`, 1), unit: unit as QuoteItem['unit'] };
  });
  if (new Set(items.map((row) => row.dimension)).size !== items.length) invalid('items');
  return items.sort((a, b) => quoteDimensions.indexOf(a.dimension) - quoteDimensions.indexOf(b.dimension));
}

export function parseQuote(body: Record<string, unknown>) {
  strictObject(body, 'body', ['deployment_revision', 'expected_quote_revision', 'currency', 'tariff_scope', 'valid_from', 'valid_until', 'source', 'reason', 'items']);
  const scope = strictObject(body.tariff_scope, 'tariff_scope', ['kind']);
  if (scope.kind !== 'deployment') invalid('tariff_scope.kind');
  const valid_from = utcTime(body.valid_from, 'valid_from');
  const valid_until = body.valid_until === undefined || body.valid_until === null ? null : utcTime(body.valid_until, 'valid_until');
  if (valid_until !== null && valid_until <= valid_from) invalid('valid_until');
  return {
    deployment_revision: int(body.deployment_revision, 'deployment_revision', 1),
    expected_quote_revision: int(body.expected_quote_revision, 'expected_quote_revision'),
    currency: currencyCode(body.currency, 'currency'), tariff_scope: { kind: 'deployment' as const }, valid_from, valid_until,
    source: source(body.source), reason: field(body.reason, 'reason', 500), items: parseItems(body.items),
  };
}

export function parseFx(body: Record<string, unknown>) {
  strictObject(body, 'body', ['base_currency', 'quote_currency', 'expected_fx_revision', 'rate_numerator', 'rate_denominator', 'observed_at',
    'valid_from', 'valid_until', 'source', 'reason']);
  const base_currency = currencyCode(body.base_currency, 'base_currency');
  if (base_currency === 'CNY') invalid('base_currency');
  if (body.quote_currency !== 'CNY') invalid('quote_currency');
  const valid_from = utcTime(body.valid_from, 'valid_from');
  const valid_until = utcTime(body.valid_until, 'valid_until');
  if (valid_until <= valid_from) invalid('valid_until');
  return {
    base_currency, quote_currency: 'CNY' as const, expected_fx_revision: int(body.expected_fx_revision, 'expected_fx_revision'),
    rate_numerator: decimalText(body.rate_numerator, 'rate_numerator', true), rate_denominator: decimalText(body.rate_denominator, 'rate_denominator', true),
    observed_at: utcTime(body.observed_at, 'observed_at'), valid_from, valid_until, source: source(body.source), reason: field(body.reason, 'reason', 500),
  };
}

function quoteItems(sql: Reader, quoteId: string, revision: number) {
  return sql.all<QuoteItem>(`SELECT dimension, rate_micro, quantity_basis, unit FROM procurement_quote_items WHERE quote_id = ? AND quote_revision = ?`,
    [quoteId, revision]).sort((a, b) => quoteDimensions.indexOf(a.dimension) - quoteDimensions.indexOf(b.dimension));
}
/** The immutable published form; replay returns exactly this. */
function quoteRecord(sql: Reader, row: QuoteRow) {
  const derived = sql.get<{ derivation_json: string }>('SELECT derivation_json FROM procurement_quote_derivations WHERE quote_id=? AND quote_revision=?',
    [row.quote_id, row.quote_revision]);
  return {
    quote_id: row.quote_id, quote_revision: row.quote_revision, deployment_id: row.deployment_id, deployment_revision: row.deployment_revision,
    provider_id: row.provider_id, account_id: row.account_id, currency: row.currency, tariff_scope: { kind: row.tariff_scope_kind },
    valid_from: row.valid_from, valid_until: row.valid_until, source: { kind: derived ? 'derived' : row.source_kind, reference: row.source_reference },
    ...(derived && { derivation: JSON.parse(derived.derivation_json) }),
    reason: row.reason, items: quoteItems(sql, row.quote_id, row.quote_revision), published_by: row.published_by, published_at: row.published_at,
    actions: ['read'],
  };
}
function nextQuoteStart(sql: Reader, row: QuoteRow) {
  return sql.get<{ valid_from: string }>(`SELECT valid_from FROM procurement_quotes WHERE quote_id = ? AND valid_from > ?
    ORDER BY valid_from LIMIT 1`, [row.quote_id, row.valid_from])?.valid_from ?? null;
}
/** Read form: the record plus the server-derived lookup window. */
function quoteView(sql: Reader, row: QuoteRow) {
  const next = nextQuoteStart(sql, row);
  return { ...quoteRecord(sql, row), lookup_until: lookupUntil(row.valid_until, next), superseded_from: next };
}

export type QuoteLookup =
  | { quote: QuoteRow; items: QuoteItem[] }
  | { reason_code: 'missing_quote' | 'quote_expired' | 'quote_deployment_revision_changed'; quote?: QuoteRow };
/**
 * The version whose start is the latest at or before `at`. A later expiry never revives an older version,
 * and the quote must be for the exact deployment revision.
 */
export function applicableQuote(sql: Reader, deploymentId: string, deploymentRevision: number, at: string): QuoteLookup {
  const row = sql.get<QuoteRow>(`SELECT q.* FROM procurement_quote_heads h JOIN procurement_quotes q ON q.quote_id = h.quote_id
    WHERE h.deployment_id = ? AND q.valid_from <= ? ORDER BY q.valid_from DESC LIMIT 1`, [deploymentId, at]);
  if (!row) return { reason_code: 'missing_quote' };
  if (row.valid_until !== null && row.valid_until <= at) return { reason_code: 'quote_expired', quote: row };
  if (row.deployment_revision !== deploymentRevision) return { reason_code: 'quote_deployment_revision_changed', quote: row };
  return { quote: row, items: quoteItems(sql, row.quote_id, row.quote_revision) };
}

export type FxLookup = { fx: FxRow } | { reason_code: 'missing_fx' | 'fx_expired'; fx?: FxRow };
export function applicableFx(sql: Reader, base: string, at: string): FxLookup {
  const row = sql.get<FxRow>(`SELECT * FROM procurement_fx_rates WHERE base_currency = ? AND quote_currency = 'CNY' AND valid_from <= ?
    ORDER BY valid_from DESC LIMIT 1`, [base, at]);
  if (!row) return { reason_code: 'missing_fx' };
  if (row.valid_until <= at) return { reason_code: 'fx_expired', fx: row };
  return { fx: row };
}
function fxRecord(row: FxRow) {
  return {
    base_currency: row.base_currency, quote_currency: row.quote_currency, fx_revision: row.fx_revision, rate_numerator: row.rate_numerator,
    rate_denominator: row.rate_denominator, observed_at: row.observed_at, valid_from: row.valid_from, valid_until: row.valid_until,
    source: { kind: row.source_kind, reference: row.source_reference }, reason: row.reason, published_by: row.published_by,
    published_at: row.published_at, actions: ['read'],
  };
}
function fxView(sql: Reader, row: FxRow) {
  const next = sql.get<{ valid_from: string }>(`SELECT valid_from FROM procurement_fx_rates WHERE base_currency = ? AND quote_currency = ?
    AND valid_from > ? ORDER BY valid_from LIMIT 1`, [row.base_currency, row.quote_currency, row.valid_from])?.valid_from ?? null;
  return { ...fxRecord(row), lookup_until: lookupUntil(row.valid_until, next), superseded_from: next };
}

const quoteHead = (sql: Reader, deploymentId: string) =>
  sql.get<{ quote_id: string; head_revision: number }>('SELECT quote_id, head_revision FROM procurement_quote_heads WHERE deployment_id = ?', [deploymentId]) ?? null;
const fxHead = (sql: Reader, base: string) =>
  sql.get<{ head_revision: number }>("SELECT head_revision FROM procurement_fx_heads WHERE base_currency = ? AND quote_currency = 'CNY'", [base])?.head_revision ?? 0;
const asOf = (value: string | undefined) => value === undefined ? undefined : utcTime(value, 'as_of');

type QuoteWindow = { deployment_revision: number; expected_quote_revision: number; valid_from: string; valid_until: string | null; reason: string };
type Deployment = ReturnType<typeof procurementDeployment>;
type QuoteHead = ReturnType<typeof quoteHead>;

function checkQuoteHead(sql: Reader, deployment: Deployment, draft: QuoteWindow) {
  const head = quoteHead(sql, deployment.deployment_id);
  const current = head?.head_revision ?? 0;
  if (draft.expected_quote_revision !== current) throw conflict('revision_changed', current, ['quote_revision']);
  if (deployment.status === 'archived') throw conflict('deployment_archived', current);
  if (draft.deployment_revision !== deployment.current_revision) throw conflict('revision_changed', current, ['deployment_revision']);
  if (head) {
    const latest = sql.get<{ valid_from: string }>('SELECT valid_from FROM procurement_quotes WHERE quote_id=? AND quote_revision=?',
      [head.quote_id, head.head_revision])!;
    if (draft.valid_from <= latest.valid_from) throw new ApiError('invalid', { fields: ['valid_from'], issues: [{ code: 'valid_from_not_after_head' }] });
  }
  return head;
}

function writeQuote(sql: Transaction, deployment: Deployment, head: QuoteHead, draft: QuoteWindow & { currency: string; items: QuoteItem[] },
  actor: string, at: number, reference: string | null, derivation?: Record<string, unknown>) {
  const now = iso(at), quoteId = head?.quote_id ?? `quote_${ulid()}`, revision = (head?.head_revision ?? 0) + 1;
  const id = deployment.deployment_id;
  if (head) sql.run('UPDATE procurement_quote_heads SET head_revision=?,updated_at=? WHERE deployment_id=?', [revision, now, id]);
  else sql.run('INSERT INTO procurement_quote_heads(deployment_id,quote_id,head_revision,updated_at) VALUES (?,?,?,?)', [id, quoteId, revision, now]);
  sql.run(`INSERT INTO procurement_quotes (quote_id,quote_revision,deployment_id,deployment_revision,provider_id,account_id,currency,
    tariff_scope_kind,valid_from,valid_until,source_kind,source_reference,reason,published_by,published_at)
    VALUES (?,?,?,?,?,?,?,'deployment',?,?,'manual',?,?,?,?)`, [quoteId, revision, id, draft.deployment_revision,
    deployment.provider_id, deployment.account_id, draft.currency, draft.valid_from, draft.valid_until, reference, draft.reason, actor, now]);
  for (const item of draft.items) {
    sql.run(`INSERT INTO procurement_quote_items (quote_id,quote_revision,dimension,rate_micro,quantity_basis,unit) VALUES (?,?,?,?,?,?)`,
      [quoteId, revision, item.dimension, item.rate_micro, item.quantity_basis, item.unit]);
  }
  if (derivation) sql.run('INSERT INTO procurement_quote_derivations(quote_id,quote_revision,derivation_json) VALUES (?,?,?)',
    [quoteId, revision, JSON.stringify(derivation)]);
  sql.run('INSERT INTO platform_audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
    [`aud_${ulid()}`, actor, 'procurement_quote.publish', id, JSON.stringify({ quote_id: quoteId, quote_revision: revision,
      deployment_revision: draft.deployment_revision, valid_from: draft.valid_from, valid_until: draft.valid_until, ...(derivation && { derived: true }) }), now]);
  return quoteRecord(sql, sql.get<QuoteRow>('SELECT * FROM procurement_quotes WHERE quote_id=? AND quote_revision=?', [quoteId, revision])!);
}

function eligibleDeploymentModels(sql: Reader, deployment: Deployment) {
  return sql.all<{ model_id: string; model_identity_revision: number; display_name: string }>(`
    SELECT DISTINCT m.id model_id,m.current_identity_revision model_identity_revision,m.display_name
    FROM models m JOIN model_discovery_matches a ON a.model_id=m.id AND a.identity_revision=m.current_identity_revision
    WHERE a.deployment_id=? AND a.deployment_revision=? AND a.status='accepted' AND m.status='active' ORDER BY m.id`,
    [deployment.deployment_id, deployment.current_revision]);
}

function derivedDraft(body: Record<string, unknown>, publish: boolean) {
  strictObject(body, 'body', ['model_id', 'deployment_revision', 'expected_quote_revision', 'valid_from', 'valid_until', 'reason',
    ...(publish ? ['preview_basis'] : [])]);
  const valid_from = utcTime(body.valid_from, 'valid_from');
  const valid_until = body.valid_until == null ? null : utcTime(body.valid_until, 'valid_until');
  if (valid_until !== null && valid_until <= valid_from) invalid('valid_until');
  return { model_id: body.model_id === undefined ? null : routeId(body.model_id, 'model_id'),
    deployment_revision: int(body.deployment_revision, 'deployment_revision', 1),
    expected_quote_revision: int(body.expected_quote_revision, 'expected_quote_revision'), valid_from, valid_until,
    reason: field(body.reason, 'reason', 500) };
}

function quoteFx(sql: Reader, code: string, at: string) {
  if (code === 'CNY') return { currency: code, revision: null, numerator: '1', denominator: '1' };
  const lookup = applicableFx(sql, code, at);
  if ('reason_code' in lookup) return lookup.reason_code;
  return { currency: code, revision: lookup.fx.fx_revision, numerator: lookup.fx.rate_numerator, denominator: lookup.fx.rate_denominator };
}

function priceDerivation(sql: Reader, deployment: Deployment, draft: ReturnType<typeof derivedDraft>, opts: ManagementOptions, actor: string) {
  checkQuoteHead(sql, deployment, draft);
  const choices = eligibleDeploymentModels(sql, deployment);
  const selected = draft.model_id !== null ? choices.find(model => model.model_id === draft.model_id)
    : choices.length === 1 ? choices[0] : undefined;
  if (!selected) throw conflict(draft.model_id !== null || !choices.length ? 'deployment_model_unmatched' : 'deployment_model_ambiguous');
  const { model_id, model_identity_revision } = selected;
  const anchor = applicableOfficialPrice(sql, model_id, draft.valid_from, model_identity_revision);
  const official = 'reason_code' in anchor ? null : anchor.price;
  const channel = readProcurementDefault(sql, deployment.provider_id, deployment.account_id);
  const model = readProcurementOverride(sql, deployment);
  const rules = purchaseRules(channel, model.overrides);
  const firstAbsolute = Object.values(model.overrides).find(rule => rule?.kind === 'absolute');
  const currency = channel.currency ?? official?.currency ?? (firstAbsolute?.kind === 'absolute' ? firstAbsolute.currency : null);
  const items: QuoteItem[] = [];
  const blocking: { dimension: PriceDimension; code: string }[] = [];
  const dimensions: Record<string, unknown>[] = [];
  for (const dimension of priceDimensions) {
    const rule = rules[dimension];
    const { source } = rule;
    const baseRate = rule.rate_micro ?? official?.prices[dimension];
    const baseCurrency = rule.currency ?? official?.currency;
    const multiplier = rule.multiplier_ppm ?? unitMultiplierPpm;
    if (baseRate == null || !currency || !baseCurrency) {
      blocking.push({ dimension, code: 'reason_code' in anchor ? anchor.reason_code : 'missing_official_dimension' });
      continue;
    }
    const commonCurrency = baseCurrency === currency;
    const from = commonCurrency ? null : quoteFx(sql, baseCurrency, draft.valid_from);
    const to = commonCurrency ? null : quoteFx(sql, currency, draft.valid_from);
    if (typeof from === 'string' || typeof to === 'string') {
      blocking.push({ dimension, code: typeof from === 'string' ? from : typeof to === 'string' ? to : 'missing_fx' });
      continue;
    }
    const numerator = BigInt(baseRate) * BigInt(multiplier) * BigInt(from?.numerator ?? '1') * BigInt(to?.denominator ?? '1');
    const denominator = BigInt(unitMultiplierPpm) * BigInt(from?.denominator ?? '1') * BigInt(to?.numerator ?? '1');
    const rate_micro = ((numerator + denominator - 1n) / denominator).toString();
    if (rate_micro.length > 38) {
      blocking.push({ dimension, code: 'derived_price_out_of_range' });
      continue;
    }
    dimensions.push({ dimension, source, base_currency: baseCurrency, base_rate_micro: baseRate, multiplier_ppm: multiplier,
      rate_micro, fx: from && to ? { from, to } : null });
    items.push({ dimension, rate_micro, quantity_basis: 1_000_000, unit: 'token' });
  }
  const derivation = { model_id, model_identity_revision, official_price: official ? { revision: official.revision,
    model_reference: official.model_reference, source_url: official.source_url, pricing_url: official.pricing_url, currency: official.currency } : null,
    channel_default: channel, deployment_override_revision: model.revision, override_deployment_revision: model.override_deployment_revision,
    dimensions, as_of: draft.valid_from, rounding: 'ceil' };
  const preview_basis = 'qv_' + hmac(opts.codeSecret, ['procurement_quote_derivation', actor, deployment, canonical(draft), derivation, blocking]);
  return { currency, items, derivation, blocking, preview_basis, actions: blocking.length ? [] : ['publish_derived_quote'] };
}

type Channel = { provider_id: string; provider_name: string; provider_status: string; account_id: string | null; raw_model: string | null };
type DeploymentPrice = Pick<Deployment, 'deployment_id' | 'current_revision' | 'status'> & { deployment_revision: number };

function channelPricing(sql: Reader, channel: Channel, deployment: DeploymentPrice | null, at: string) {
  const account_default = channel.account_id ? readProcurementDefault(sql, channel.provider_id, channel.account_id) : null;
  const deployment_override = deployment && deployment.current_revision === deployment.deployment_revision && channel.account_id
    ? readProcurementOverride(sql, { ...deployment, account_id: channel.account_id, provider_id: channel.provider_id }) : null;
  const current = deployment && applicableQuote(sql, deployment.deployment_id, deployment.deployment_revision, at);
  return { ...channel, account_default, deployment_id: deployment?.deployment_id ?? null, deployment_revision: deployment?.deployment_revision ?? null,
    deployment_override, purchase_rules: purchaseRules(account_default, deployment_override?.overrides),
    quote: current && 'items' in current ? quoteView(sql, current.quote) : null,
    quote_reason: current && 'reason_code' in current ? current.reason_code : null };
}

function modelChannelPricing(sql: Reader, modelId: string, poolRevision: number, at: string) {
  const legacy = sql.get<Channel & { endpoint_id: string | null }>(`SELECT p.id provider_id,p.name provider_name,p.status provider_status,
    dc.account_id,dc.endpoint_id,m.upstream_name raw_model FROM models m JOIN providers p ON p.id=m.provider_id
    LEFT JOIN provider_channel_defaults dc ON dc.provider_id=p.id WHERE m.id=?`, [modelId]);
  if (!legacy || (poolRevision && !sql.get('SELECT 1 FROM model_pool_revisions WHERE model_id=? AND pool_revision=?', [modelId, poolRevision]))) {
    throw new ApiError('not_found');
  }
  const { endpoint_id, ...channel } = legacy;
  const exact = endpoint_id && channel.account_id ? sql.all<DeploymentPrice>(`SELECT d.deployment_id,d.status,d.current_revision,
    d.current_revision deployment_revision FROM model_deployments d JOIN model_deployment_revisions r ON r.deployment_id=d.deployment_id
      AND r.deployment_revision=d.current_revision JOIN provider_endpoints e ON e.endpoint_id=d.endpoint_id
    JOIN provider_accounts a ON a.account_id=d.account_id JOIN provider_account_endpoints l ON l.account_id=d.account_id AND l.endpoint_id=d.endpoint_id
    WHERE d.provider_id=? AND d.account_id=? AND d.endpoint_id=? AND d.status='active' AND a.status='active' AND e.status='active'
      AND l.state='enabled' AND r.endpoint_revision=e.current_revision AND r.upstream_model=? LIMIT 2`,
    [channel.provider_id, channel.account_id, endpoint_id, channel.raw_model]) : [];
  const deployment_match = exact.length === 1 ? 'exact' : exact.length ? 'ambiguous' : 'missing';
  const direct = channelPricing(sql, channel, exact.length === 1 ? exact[0]! : null, at);
  const identity = currentIdentity(sql, modelId);
  const pool = poolMembers(sql, modelId, poolRevision).map(member => {
    const { deployment, codes } = assessMember(sql, modelId, identity, member, at);
    if (!deployment) throw new Error('Missing published model pool deployment');
    const provider = sql.get<{ name: string }>('SELECT name FROM providers WHERE id=?', [deployment.provider_id])!;
    const pricing = channelPricing(sql, { provider_id: deployment.provider_id, provider_name: provider.name,
      provider_status: deployment.provider_status, account_id: deployment.account_id, raw_model: deployment.upstream_model },
    { ...deployment, deployment_revision: member.deployment_revision }, at);
    return { ...pricing, priority: member.priority, eligible: codes.length === 0, reasons: codes };
  });
  return { model_id: modelId, legacy: { ...direct, deployment_match }, pool_revision: poolRevision || null, pool, actions: ['read'] };
}

export function procurementRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const P = '/v1/platform';

  app.get(`${P}/models/:model_id/channel-pricing`, c => {
    const now = opts.now();
    platformActor(store, c, now);
    const model = routeId(c.req.param('model_id'), 'model_id');
    const revision = queryValue(c, 'pool_revision');
    if (revision !== undefined && !/^[1-9]\d{0,15}$/.test(revision)) invalid('pool_revision');
    const pool = revision === undefined ? headRevision(store.system, model) : int(Number(revision), 'pool_revision', 1);
    return c.json(modelChannelPricing(store.system, model, pool, iso(now)));
  });

  app.post(`${P}/deployments/:deployment_id/quotes`, async (c) => {
    const body = await json(c);
    const at = opts.now();
    const actor = platformActor(store, c, at);
    if (!c.req.header('Idempotency-Key')) invalid('Idempotency-Key');
    const deploymentId = c.req.param('deployment_id');
    const draft = parseQuote(body);
    const op = operation(c, opts.codeSecret, at, actor, draft);
    return store.system.write((sql) => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const deployment = procurementDeployment(sql, deploymentId);
      const head = checkQuoteHead(sql, deployment, draft);
      return op.complete(sql, { status: 201, payload: writeQuote(sql, deployment, head, draft, actor, at, draft.source.reference) });
    });
  });

  app.post(`${P}/deployments/:deployment_id/quotes/derive/preview`, async c => {
    const actor = platformActor(store, c, opts.now());
    const draft = derivedDraft(await json(c), false);
    const deployment = procurementDeployment(store.system, c.req.param('deployment_id'));
    return c.json(priceDerivation(store.system, deployment, draft, opts, actor));
  });

  app.post(`${P}/deployments/:deployment_id/quotes/derive/publish`, async c => {
    const at = opts.now(), actor = platformActor(store, c, at), body = await json(c);
    const draft = derivedDraft(body, true), previewBasis = field(body.preview_basis, 'preview_basis', 128);
    const op = operation(c, opts.codeSecret, at, actor, [draft, previewBasis]);
    if (!op.key) invalid('Idempotency-Key');
    const id = c.req.param('deployment_id');
    return store.system.write(sql => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const deployment = procurementDeployment(sql, id);
      const current = priceDerivation(sql, deployment, draft, opts, actor);
      if (current.preview_basis !== previewBasis) throw conflict('procurement_preview_changed');
      if (!current.currency || current.blocking.length) throw new ApiError('invalid', { issues: current.blocking });
      const quote = writeQuote(sql, deployment, quoteHead(sql, id), { ...draft, currency: current.currency, items: current.items },
        actor, at, null, current.derivation);
      return op.complete(sql, { status: 201, payload: quote });
    });
  });

  app.get(`${P}/deployments/:deployment_id/quotes`, (c) => {
    const actor = platformActor(store, c, opts.now());
    const deploymentId = c.req.param('deployment_id');
    const sql = store.system;
    const deployment = procurementDeployment(sql, deploymentId);
    const when = asOf(queryValue(c, 'as_of'));
    const p = boundPage(c, opts.codeSecret, actor, { deploymentId, as_of: when ?? null });
    const head = quoteHead(sql, deploymentId);
    const total = head?.head_revision ?? 0;
    const rows = head ? sql.all<QuoteRow>(`SELECT * FROM procurement_quotes WHERE quote_id = ? ORDER BY quote_revision DESC LIMIT ? OFFSET ?`,
      [head.quote_id, p.limit, p.offset]) : [];
    const eligible_models = eligibleDeploymentModels(sql, deployment);
    const actions = ['read_procurement_override', ...(deployment.status === 'archived' ? [] : ['publish_quote', ...(eligible_models.length ? ['derive_quote'] : [])])];
    const result: Record<string, unknown> = { ...p.page(rows.map((row) => quoteView(sql, row)), total, actions),
      deployment_revision: deployment.current_revision, head_revision: total, eligible_models };
    if (when !== undefined) {
      const found = applicableQuote(sql, deploymentId, deployment.current_revision, when);
      result.applicable = 'items' in found ? quoteView(sql, found.quote) : null;
      if (!('items' in found)) result.applicable_reason = found.reason_code;
    }
    return c.json(result);
  });

  app.get(`${P}/deployments/:deployment_id/quotes/:quote_id/revisions/:quote_revision`, (c) => {
    platformActor(store, c, opts.now());
    const raw = c.req.param('quote_revision');
    if (!/^[1-9]\d{0,15}$/.test(raw)) throw new ApiError('not_found');
    const deploymentId = c.req.param('deployment_id');
    procurementDeployment(store.system, deploymentId);
    const row = store.system.get<QuoteRow>(`SELECT q.* FROM procurement_quotes q JOIN procurement_quote_heads h ON h.quote_id = q.quote_id
      WHERE h.deployment_id = ? AND q.quote_id = ? AND q.quote_revision = ?`, [deploymentId, c.req.param('quote_id'), Number(raw)]);
    if (!row) throw new ApiError('not_found');
    return c.json(quoteView(store.system, row));
  });

  app.post(`${P}/procurement/fx-rates`, async (c) => {
    const body = await json(c);
    const at = opts.now();
    const actor = platformActor(store, c, at);
    if (!c.req.header('Idempotency-Key')) invalid('Idempotency-Key');
    const draft = parseFx(body);
    const op = operation(c, opts.codeSecret, at, actor, draft);
    return store.system.write((sql) => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const current = fxHead(sql, draft.base_currency);
      if (draft.expected_fx_revision !== current) throw conflict('revision_changed', current, ['fx_revision']);
      const now = iso(at);
      if (draft.observed_at > now) invalid('observed_at');
      if (current) {
        const latest = sql.get<{ valid_from: string }>(`SELECT valid_from FROM procurement_fx_rates WHERE base_currency = ? AND quote_currency = 'CNY'
          AND fx_revision = ?`, [draft.base_currency, current])!;
        if (draft.valid_from <= latest.valid_from) throw new ApiError('invalid', { fields: ['valid_from'], issues: [{ code: 'valid_from_not_after_head' }] });
      }
      const revision = current + 1;
      sql.run(`INSERT INTO procurement_fx_heads (base_currency, quote_currency, head_revision, updated_at) VALUES (?, 'CNY', ?, ?)
        ON CONFLICT(base_currency, quote_currency) DO UPDATE SET head_revision = excluded.head_revision, updated_at = excluded.updated_at`,
        [draft.base_currency, revision, now]);
      sql.run(`INSERT INTO procurement_fx_rates (base_currency, quote_currency, fx_revision, rate_numerator, rate_denominator, observed_at, valid_from,
        valid_until, source_kind, source_reference, reason, published_by, published_at) VALUES (?, 'CNY', ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?)`,
        [draft.base_currency, revision, draft.rate_numerator, draft.rate_denominator, draft.observed_at, draft.valid_from, draft.valid_until,
          draft.source.reference, draft.reason, actor, now]);
      sql.run('INSERT INTO platform_audit (id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?)',
        [`aud_${ulid()}`, actor, 'procurement_fx.publish', `${draft.base_currency}/CNY`, JSON.stringify({ fx_revision: revision,
          valid_from: draft.valid_from, valid_until: draft.valid_until }), now]);
      const row = sql.get<FxRow>(`SELECT * FROM procurement_fx_rates WHERE base_currency = ? AND quote_currency = 'CNY' AND fx_revision = ?`,
        [draft.base_currency, revision])!;
      return op.complete(sql, { status: 201, payload: fxRecord(row) });
    });
  });

  app.get(`${P}/procurement/fx-rates`, (c) => {
    const actor = platformActor(store, c, opts.now());
    const base = currencyCode(queryValue(c, 'base_currency'), 'base_currency');
    if (base === 'CNY') invalid('base_currency');
    const when = asOf(queryValue(c, 'as_of'));
    const p = boundPage(c, opts.codeSecret, actor, { base, as_of: when ?? null });
    const sql = store.system;
    const total = fxHead(sql, base);
    const rows = sql.all<FxRow>(`SELECT * FROM procurement_fx_rates WHERE base_currency = ? AND quote_currency = 'CNY'
      ORDER BY fx_revision DESC LIMIT ? OFFSET ?`, [base, p.limit, p.offset]);
    const result: Record<string, unknown> = { ...p.page(rows.map((row) => fxView(sql, row)), total, ['publish_fx_rate']), head_revision: total };
    if (when !== undefined) {
      const found = applicableFx(sql, base, when);
      result.applicable = 'fx' in found && !('reason_code' in found) ? fxView(sql, found.fx) : null;
      if ('reason_code' in found) result.applicable_reason = found.reason_code;
    }
    return c.json(result);
  });

  app.get(`${P}/procurement/fx-rates/:base_currency/:quote_currency/revisions/:fx_revision`, (c) => {
    platformActor(store, c, opts.now());
    const raw = c.req.param('fx_revision');
    if (c.req.param('quote_currency') !== 'CNY' || !/^[A-Z]{3}$/.test(c.req.param('base_currency')) || !/^[1-9]\d{0,15}$/.test(raw)) {
      throw new ApiError('not_found');
    }
    const row = store.system.get<FxRow>(`SELECT * FROM procurement_fx_rates WHERE base_currency = ? AND quote_currency = 'CNY' AND fx_revision = ?`,
      [c.req.param('base_currency'), Number(raw)]);
    if (!row) throw new ApiError('not_found');
    return c.json(fxView(store.system, row));
  });
}
