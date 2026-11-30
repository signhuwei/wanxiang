import type { Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { iso } from './credentials';
import { int, platformActor, type ManagementOptions } from './management';
import { boundPage, conflict, currencyCode, decimalText, queryValue, replay, requirePlatformAdmin, routeIdPattern,
  strictObject, utcTime } from './routing-http';
import type { Store, Transaction } from './store';

export const priceDimensions = ['input', 'output', 'cache_read', 'cache_write'] as const;
export const unitMultiplierPpm = 1_000_000;
export type PriceDimension = typeof priceDimensions[number];
export type OfficialPrices = Record<PriceDimension, string | null>;
type Reader = Pick<Transaction, 'get' | 'all'>;
type OfficialRow = {
  model_id: string; revision: number; model_identity_revision: number; model_reference: string; source_url: string;
  pricing_url: string; currency: string; prices_json: string; valid_from: string; valid_until: string | null;
  published_by: string; published_at: string;
};
export type OfficialPrice = Omit<OfficialRow, 'prices_json'> & { prices: OfficialPrices };
type ChannelDefault = { provider_id: string; account_id: string; revision: number; currency: string | null;
  multiplier_ppm: Record<PriceDimension, number> };
type ChannelDefaultRow = Omit<ChannelDefault, 'multiplier_ppm'> & { multiplier_ppm_json: string };
type Override = { kind: 'absolute'; currency: string; rate_micro: string } | { kind: 'ratio'; ratio_ppm: number };
type Overrides = Record<PriceDimension, Override | null>;
type OverrideRow = { deployment_id: string; deployment_revision: number; revision: number; overrides_json: string };
type DeploymentHead = { deployment_id: string; provider_id: string; account_id: string; status: string; current_revision: number };

function mapDimensions<T>(map: (dimension: PriceDimension) => T) {
  return Object.fromEntries(priceDimensions.map(dimension => [dimension, map(dimension)])) as Record<PriceDimension, T>;
}

function modelIdentity(sql: Reader, modelId: string) {
  const model = routeIdPattern.test(modelId) && sql.get<{ current_identity_revision: number | null }>(
    'SELECT current_identity_revision FROM models WHERE id=?', [modelId]);
  if (!model) throw new ApiError('not_found');
  return model.current_identity_revision;
}

function official({ prices_json, ...row }: OfficialRow): OfficialPrice {
  return { ...row, prices: JSON.parse(prices_json) as OfficialPrices };
}

export function readOfficialPrice(sql: Reader, modelId: string, revision: number) {
  const row = sql.get<OfficialRow>('SELECT * FROM official_model_prices WHERE model_id=? AND revision=?', [modelId, revision]);
  return row ? official(row) : null;
}

type OfficialPriceLookup = { price: OfficialPrice }
  | { reason_code: 'missing_official_price' | 'official_price_expired'; price?: OfficialPrice };

export function applicableOfficialPrice(sql: Reader, modelId: string, at: string, identityRevision?: number): OfficialPriceLookup {
  const identity = identityRevision ?? modelIdentity(sql, modelId);
  const row = sql.get<OfficialRow>(`SELECT * FROM official_model_prices WHERE model_id=? AND model_identity_revision=? AND valid_from<=?
    ORDER BY valid_from DESC LIMIT 1`, [modelId, identity, at]);
  if (!row) return { reason_code: 'missing_official_price' };
  const price = official(row);
  return row.valid_until !== null && row.valid_until <= at ? { reason_code: 'official_price_expired', price } : { price };
}

function officialHead(sql: Reader, modelId: string) {
  return sql.get<{ revision: number }>('SELECT max(revision) revision FROM official_model_prices WHERE model_id=?', [modelId])?.revision ?? 0;
}

function officialUrl(value: unknown, name: string) {
  const text = field(value, name, 2000);
  const url = URL.parse(text);
  if (!url || url.protocol !== 'https:' || url.username || url.password) invalid(name);
  return url.href;
}

function officialDraft(body: Record<string, unknown>) {
  strictObject(body, 'body', ['expected_revision', 'model_identity_revision', 'model_reference', 'source_url', 'pricing_url',
    'currency', 'prices', 'valid_from', 'valid_until']);
  const prices = strictObject(body.prices, 'prices', priceDimensions);
  const valid_from = utcTime(body.valid_from, 'valid_from');
  const valid_until = body.valid_until == null ? null : utcTime(body.valid_until, 'valid_until');
  if (valid_until !== null && valid_until <= valid_from) invalid('valid_until');
  return { expected_revision: int(body.expected_revision, 'expected_revision'),
    model_identity_revision: int(body.model_identity_revision, 'model_identity_revision', 1),
    model_reference: field(body.model_reference, 'model_reference', 200).trim(), source_url: officialUrl(body.source_url, 'source_url'),
    pricing_url: officialUrl(body.pricing_url, 'pricing_url'), currency: currencyCode(body.currency, 'currency'),
    prices: mapDimensions(dimension => prices[dimension] === null ? null : decimalText(prices[dimension], `prices.${dimension}`)),
    valid_from, valid_until };
}

function requireAccount(sql: Reader, providerId: string, accountId: string) {
  if (!sql.get('SELECT 1 FROM provider_accounts WHERE provider_id=? AND account_id=?', [providerId, accountId])) {
    throw new ApiError('not_found');
  }
}

export function readProcurementDefault(sql: Reader, providerId: string, accountId: string): ChannelDefault {
  const current = sql.get<ChannelDefaultRow>(`SELECT provider_id,account_id,revision,currency,multiplier_ppm_json FROM procurement_channel_defaults
    WHERE provider_id=? AND account_id=? ORDER BY revision DESC LIMIT 1`, [providerId, accountId]);
  if (!current) return { provider_id: providerId, account_id: accountId, revision: 0, currency: null,
    multiplier_ppm: mapDimensions(() => unitMultiplierPpm) };
  const { multiplier_ppm_json, ...row } = current;
  return { ...row, multiplier_ppm: JSON.parse(multiplier_ppm_json) as ChannelDefault['multiplier_ppm'] };
}

function channelMultipliers(value: unknown) {
  if (typeof value === 'number') return mapDimensions(() => int(value, 'multiplier_ppm'));
  const factors = strictObject(value, 'multiplier_ppm', priceDimensions);
  return mapDimensions(dimension => int(factors[dimension], `multiplier_ppm.${dimension}`));
}

export function procurementDeployment(sql: Reader, id: string): DeploymentHead {
  const row = routeIdPattern.test(id) && sql.get<DeploymentHead>(`SELECT deployment_id,provider_id,account_id,status,current_revision
    FROM model_deployments WHERE deployment_id=?`, [id]);
  if (!row) throw new ApiError('not_found');
  return row;
}

export function readProcurementOverride(sql: Reader, deployment: DeploymentHead) {
  const { deployment_id, current_revision: deployment_revision } = deployment;
  const row = sql.get<OverrideRow>(`SELECT deployment_id,deployment_revision,revision,overrides_json FROM procurement_deployment_overrides
    WHERE deployment_id=? ORDER BY revision DESC LIMIT 1`, [deployment_id]);
  return { deployment_id, deployment_revision, revision: row?.revision ?? 0,
    override_deployment_revision: row?.deployment_revision ?? null,
    overrides: row?.deployment_revision === deployment_revision ? JSON.parse(row.overrides_json) as Overrides : mapDimensions(() => null) };
}

export function purchaseRules(channel: ChannelDefault | null, overrides?: Overrides) {
  return mapDimensions(dimension => {
    const rule = overrides?.[dimension];
    if (rule?.kind === 'absolute') return {
      source: 'absolute' as const, currency: rule.currency, rate_micro: rule.rate_micro, multiplier_ppm: null,
    };
    return { source: rule?.kind === 'ratio' ? 'model_ratio' as const : channel ? 'channel_default' as const : 'unavailable' as const,
      currency: null, rate_micro: null, multiplier_ppm: rule?.ratio_ppm ?? channel?.multiplier_ppm[dimension] ?? null };
  });
}

function overrideDraft(body: Record<string, unknown>) {
  strictObject(body, 'body', ['expected_revision', 'deployment_revision', 'overrides']);
  const overrides = strictObject(body.overrides, 'overrides', priceDimensions);
  return { expected_revision: int(body.expected_revision, 'expected_revision'),
    deployment_revision: int(body.deployment_revision, 'deployment_revision', 1),
    overrides: mapDimensions<Override | null>(dimension => {
      const raw = overrides[dimension];
      if (raw == null) return null;
      const key = `overrides.${dimension}`;
      const rule = strictObject(raw, key, ['kind', 'currency', 'rate_micro', 'ratio_ppm']);
      if (rule.kind === 'absolute') {
        strictObject(rule, key, ['kind', 'currency', 'rate_micro']);
        return { kind: rule.kind, currency: currencyCode(rule.currency, `${key}.currency`), rate_micro: decimalText(rule.rate_micro, `${key}.rate_micro`) };
      }
      if (rule.kind === 'ratio') {
        strictObject(rule, key, ['kind', 'ratio_ppm']);
        return { kind: rule.kind, ratio_ppm: int(rule.ratio_ppm, `${key}.ratio_ppm`) };
      }
      invalid(`${key}.kind`);
    }) };
}

function pricingAudit(sql: Transaction, actor: string, action: string, target: string, detail: Record<string, unknown>, at: number) {
  sql.run('INSERT INTO platform_audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
    [`aud_${ulid()}`, actor, action, target, JSON.stringify(detail), iso(at)]);
}

export function modelPricingRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const officialPath = '/v1/platform/models/:model_id/official-prices';
  const defaultPath = '/v1/platform/providers/:provider_id/accounts/:account_id/procurement-default';
  const overridePath = '/v1/platform/deployments/:deployment_id/procurement-override';

  app.get(officialPath, c => {
    const now = opts.now(), actor = platformActor(store, c, now), model = c.req.param('model_id');
    const identity = modelIdentity(store.system, model);
    const time = queryValue(c, 'as_of');
    const when = time === undefined ? iso(now) : utcTime(time, 'as_of');
    const page = boundPage(c, opts.codeSecret, actor, { model, as_of: time === undefined ? null : when });
    const head = officialHead(store.system, model);
    const rows = store.system.all<OfficialRow>(`SELECT * FROM official_model_prices WHERE model_id=?
      ORDER BY revision DESC LIMIT ? OFFSET ?`, [model, page.limit, page.offset]);
    const current = applicableOfficialPrice(store.system, model, when, identity ?? undefined);
    return c.json({ ...page.page(rows.map(row => ({ ...official(row), actions: ['read'] })), head, identity === null ? [] : ['publish_official_price']),
      head_revision: head, model_identity_revision: identity, applicable: 'reason_code' in current ? null : current.price,
      ...('reason_code' in current && { applicable_reason: current.reason_code }) });
  });

  app.get(officialPath + '/:revision', c => {
    platformActor(store, c, opts.now());
    const raw = c.req.param('revision') ?? '';
    const row = /^[1-9]\d{0,15}$/.test(raw) ? readOfficialPrice(store.system, c.req.param('model_id') ?? '', Number(raw)) : null;
    if (!row) throw new ApiError('not_found');
    return c.json({ ...row, actions: ['read'] });
  });

  app.post(officialPath, async c => {
    const at = opts.now(), actor = platformActor(store, c, at), model = c.req.param('model_id');
    const draft = officialDraft(await json(c));
    const op = operation(c, opts.codeSecret, at, actor, draft);
    if (!op.key) invalid('Idempotency-Key');
    return store.system.write(sql => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const identity = modelIdentity(sql, model), head = officialHead(sql, model);
      if (draft.expected_revision !== head) throw conflict('revision_changed', head, ['official_price_revision']);
      if (identity !== draft.model_identity_revision) throw conflict('revision_changed', identity, ['model_identity_revision']);
      const latest = sql.get<{ valid_from: string }>(`SELECT valid_from FROM official_model_prices
        WHERE model_id=? AND model_identity_revision=? ORDER BY valid_from DESC LIMIT 1`, [model, identity]);
      if (latest && draft.valid_from <= latest.valid_from) invalid('valid_from');
      const revision = head + 1;
      sql.run(`INSERT INTO official_model_prices (model_id,revision,model_identity_revision,model_reference,source_url,pricing_url,
        currency,prices_json,valid_from,valid_until,published_by,published_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [model, revision, identity, draft.model_reference, draft.source_url, draft.pricing_url, draft.currency,
          JSON.stringify(draft.prices), draft.valid_from, draft.valid_until, actor, iso(at)]);
      pricingAudit(sql, actor, 'official_model_price.publish', model, { revision, model_identity_revision: identity }, at);
      return op.complete(sql, { status: 201, payload: { ...readOfficialPrice(sql, model, revision), actions: ['read'] } });
    });
  });

  app.get(defaultPath, c => {
    platformActor(store, c, opts.now());
    const provider = c.req.param('provider_id'), account = c.req.param('account_id');
    requireAccount(store.system, provider, account);
    return c.json({ ...readProcurementDefault(store.system, provider, account), actions: ['update_procurement_default'] });
  });

  app.put(defaultPath, async c => {
    const at = opts.now(), actor = platformActor(store, c, at), provider = c.req.param('provider_id'), account = c.req.param('account_id');
    const body = strictObject(await json(c), 'body', ['expected_revision', 'currency', 'multiplier_ppm']);
    const revision = int(body.expected_revision, 'expected_revision');
    const currency = body.currency === null ? null : currencyCode(body.currency, 'currency');
    const multiplier = channelMultipliers(body.multiplier_ppm);
    const op = operation(c, opts.codeSecret, at, actor, { revision, currency, multiplier });
    if (!op.key) invalid('Idempotency-Key');
    return store.system.write(sql => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      requireAccount(sql, provider, account);
      const previous = readProcurementDefault(sql, provider, account);
      if (revision !== previous.revision) throw conflict('revision_changed', previous.revision, ['procurement_default_revision']);
      sql.run(`INSERT INTO procurement_channel_defaults(provider_id,account_id,revision,currency,multiplier_ppm_json,published_by,published_at)
        VALUES(?,?,?,?,?,?,?)`, [provider, account, revision + 1, currency, JSON.stringify(multiplier), actor, iso(at)]);
      pricingAudit(sql, actor, 'procurement_default.publish', account, { provider_id: provider, revision: revision + 1 }, at);
      return op.complete(sql, { status: 200, payload: { ...readProcurementDefault(sql, provider, account), actions: ['update_procurement_default'] } });
    });
  });

  app.get(overridePath, c => {
    platformActor(store, c, opts.now());
    const deployment = procurementDeployment(store.system, c.req.param('deployment_id'));
    return c.json({ ...readProcurementOverride(store.system, deployment), actions: deployment.status === 'archived' ? [] : ['update_procurement_override'] });
  });

  app.put(overridePath, async c => {
    const at = opts.now(), actor = platformActor(store, c, at), id = c.req.param('deployment_id');
    const draft = overrideDraft(await json(c));
    const op = operation(c, opts.codeSecret, at, actor, draft);
    if (!op.key) invalid('Idempotency-Key');
    return store.system.write(sql => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const deployment = procurementDeployment(sql, id), current = readProcurementOverride(sql, deployment);
      if (deployment.status === 'archived') throw conflict('deployment_archived', current.revision);
      if (draft.deployment_revision !== deployment.current_revision) throw conflict('revision_changed', deployment.current_revision, ['deployment_revision']);
      if (draft.expected_revision !== current.revision) throw conflict('revision_changed', current.revision, ['procurement_override_revision']);
      sql.run(`INSERT INTO procurement_deployment_overrides(deployment_id,deployment_revision,revision,overrides_json,published_by,published_at)
        VALUES(?,?,?,?,?,?)`, [id, draft.deployment_revision, current.revision + 1, JSON.stringify(draft.overrides), actor, iso(at)]);
      pricingAudit(sql, actor, 'procurement_override.publish', id, { deployment_revision: draft.deployment_revision, revision: current.revision + 1 }, at);
      return op.complete(sql, { status: 200, payload: { ...readProcurementOverride(sql, deployment), actions: ['update_procurement_override'] } });
    });
  });
}
