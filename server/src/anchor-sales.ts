import { ApiError, invalid } from './api';
import type { ModelRate } from './commerce-data';
import { enumField, int } from './management';
import { applicableOfficialPrice, priceDimensions, readOfficialPrice, type PriceDimension } from './model-pricing';
import { applicableFx } from './procurement';
import type { Transaction } from './store';

export type AnchorPricing = {
  anchor_revision: number; fx_revision: number | null; discount_ppm: number;
  input_price_mode: 'exact' | 'integer'; input_price_erasers: number | null;
};
type Reader = Pick<Transaction, 'get' | 'all'>;
type Exchange = { fx_revision: number; rate_numerator: string; rate_denominator: string };

function rounded(numerator: bigint, denominator: bigint) {
  const value = (2n * numerator + denominator) / (2n * denominator);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalid('anchor_pricing');
  return Number(value);
}

function exchange(sql: Reader, currency: string, revision: unknown, at: string, pinned: boolean) {
  if (currency === 'CNY') {
    if (revision != null) invalid('fx_revision');
    return { fx_revision: null, rate_numerator: '1', rate_denominator: '1' };
  }
  if (revision != null) {
    const version = int(revision, 'fx_revision', 1);
    const row = sql.get<Exchange>(`SELECT fx_revision,rate_numerator,rate_denominator FROM procurement_fx_rates
      WHERE base_currency=? AND quote_currency='CNY' AND fx_revision=? AND valid_from<=?`, [currency, version, at]);
    if (!row) invalid('fx_revision');
    return row;
  }
  if (pinned) invalid('fx_revision');
  const match = applicableFx(sql, currency, at);
  if ('reason_code' in match) throw new ApiError('conflict', { reason: match.reason_code });
  return match.fx;
}

export function deriveSalesPrice(sql: Reader, modelId: string, draft: Record<string, unknown>, at: string, pinned: boolean,
  multiplierPpm?: Record<PriceDimension, number>) {
  const discount = int(draft.discount_ppm, 'discount_ppm', 0, 1_000_000);
  const mode = enumField(draft.input_price_mode, 'input_price_mode', ['exact', 'integer'] as const);
  let anchor;
  if (draft.anchor_revision !== undefined) {
    anchor = readOfficialPrice(sql, modelId, int(draft.anchor_revision, 'anchor_revision', 1));
    if (!anchor || anchor.valid_from > at) invalid('anchor_revision');
    const identity = sql.get<{ current_identity_revision: number | null }>('SELECT current_identity_revision FROM models WHERE id=?', [modelId]);
    if (identity?.current_identity_revision !== anchor.model_identity_revision) {
      throw new ApiError('conflict', { reason: 'official_price_identity_changed' });
    }
  } else {
    if (pinned) invalid('anchor_revision');
    const found = applicableOfficialPrice(sql, modelId, at);
    if ('reason_code' in found) throw new ApiError('conflict', { reason: found.reason_code });
    anchor = found.price;
  }
  const fx = exchange(sql, anchor.currency, draft.fx_revision, at, pinned);
  const numerator = BigInt(discount) * BigInt(fx.rate_numerator);
  // Native-currency micros per million become integer milli erasers per million.
  const denominator = 1_000_000_000n * BigInt(fx.rate_denominator);
  const calculated_rates = Object.fromEntries(priceDimensions.map(dimension => {
    const price = anchor.prices[dimension];
    if (price === null) throw new ApiError('conflict', { reason: 'official_price_incomplete', dimension });
    const multiplier = BigInt(multiplierPpm?.[dimension] ?? 1_000_000);
    return [`${dimension}_milli_per_mtok`, rounded(BigInt(price) * numerator * multiplier, denominator * 1_000_000n)];
  })) as ModelRate;
  const input_tier_erasers = rounded(BigInt(calculated_rates.input_milli_per_mtok), 1000n);
  let input_price_erasers = null;
  if (mode === 'integer') {
    if (pinned && draft.input_price_erasers == null) invalid('input_price_erasers');
    input_price_erasers = draft.input_price_erasers == null ? input_tier_erasers : int(draft.input_price_erasers, 'input_price_erasers');
  } else if (draft.input_price_erasers != null) invalid('input_price_erasers');
  const rates = { ...calculated_rates, input_milli_per_mtok: input_price_erasers === null
    ? calculated_rates.input_milli_per_mtok : int(input_price_erasers * 1000, 'input_price_erasers') };
  int(rates.input_milli_per_mtok * 1000, 'input_multiplier_ppm');
  const anchor_pricing: AnchorPricing = { anchor_revision: anchor.revision, fx_revision: fx.fx_revision,
    discount_ppm: discount, input_price_mode: mode, input_price_erasers };
  return { ...rates, anchor_pricing, calculated_rates, input_tier_erasers, anchor_currency: anchor.currency };
}
