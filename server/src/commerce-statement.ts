import type { Context } from 'hono';
import { invalid } from './api';
import { rateKeys, type ModelRate } from './commerce-data';
import { day, iso } from './credentials';
import { enumField, pagination } from './management';
import { salesCostMilli, type RoutingTokenUsage } from './routing-money';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;
type Usage = RoutingTokenUsage & Partial<ModelRate> & {
  id: string; at: string; request_id: string; user_id: string; model_id: string; model: string;
  lease_id: string | null; lease_status: string | null; used_milli: number | null; settlement_id: string | null;
  settled_at: string | null; complete: number; exact_route: number; cost_milli: number | null;
  rate_version_id: string | null; platform_revision: number | null; procurement_state: string | null; procurement_json: string | null;
  repricing_json: string | null;
};
export type StatementAttribution = Pick<Usage, 'complete' | 'exact_route' | 'cost_milli' | 'lease_status' | 'lease_id' | 'used_milli'>;

function dateBound(c: Context, name: 'from' | 'to') {
  const value = c.req.query(name);
  if (value === undefined) return null;
  const start = Date.parse(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(start) || iso(start).slice(0, 10) !== value) invalid(name);
  return iso(start - 8 * 3600_000 + (name === 'to' ? day : 0));
}

function linkedExpense(store: Store, json: string | null, state: string | null) {
  if (!json) return null;
  const charge = JSON.parse(json) as { tenant_id: string; device_id: string; request_id: string; attempt_id: string; account_id: string };
  const reference = [charge.tenant_id, charge.device_id, charge.request_id, charge.attempt_id].join('/');
  const expense = store.system.get<Record<string, unknown>>(`SELECT e.id AS expense_id,r.actual_amount_micro,r.actual_cny_micro,
    r.reference AS supplier_reference,r.reconciled_at FROM channel_ledger e LEFT JOIN channel_expense_reconciliations r ON r.expense_id=e.id
    WHERE e.account_id=? AND e.kind='expense' AND e.recorded_by='system:routing' AND e.reference=?`,
    [charge.account_id, reference]);
  return { ...charge, state, ...expense };
}

function measuredRates(row: Usage) {
  if (!row.rate_version_id) return null;
  const rates = Object.fromEntries(rateKeys.map(key => [key, row[key]])) as ModelRate;
  try {
    return row.cost_milli === salesCostMilli(row, rates) ? rates : null;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return null;
  }
}

export function attributedUsage(sql: Reader, row: StatementAttribution, verifiedLeases: Map<string, boolean>) {
  if (!row.complete || row.cost_milli === null || row.lease_status !== 'settled' || !row.lease_id) return false;
  if (row.exact_route) return true;
  if (!verifiedLeases.has(row.lease_id)) {
    const totals = sql.get<{ total: number; incomplete: number }>(`SELECT coalesce(sum(cost_milli),0) total,
      coalesce(sum(cost_milli IS NULL OR complete=0),0) incomplete FROM usage WHERE lease_id=?`, [row.lease_id])!;
    verifiedLeases.set(row.lease_id, !totals.incomplete && totals.total === row.used_milli);
  }
  return verifiedLeases.get(row.lease_id)!;
}

export function commerceStatement(c: Context, store: Store, sql: Reader, platform: boolean) {
  const kind = enumField(c.req.query('kind') ?? 'usage', 'kind', ['usage', 'ledger'] as const);
  const from = dateBound(c, 'from'), to = dateBound(c, 'to');
  if (from && to && from >= to) invalid('from', 'to');
  const paging = pagination(c);
  const dateFilter = '(? IS NULL OR x.at>=?) AND (? IS NULL OR x.at<?)';
  const values = [from, from, to, to, paging.query];
  if (kind === 'ledger') {
    const where = `FROM commerce_ledger x WHERE ${dateFilter} AND instr(lower(x.id || ' ' || x.kind || ' ' || coalesce(x.request_ref,'')),lower(?))>0`;
    const total = sql.get<{ n: number }>('SELECT count(*) n ' + where, values)!.n;
    const items = sql.all<Record<string, unknown>>(`SELECT id,kind,amount_milli,lease_id,request_ref,user_id,at,note ${where}
      ORDER BY x.at DESC,x.id DESC LIMIT ? OFFSET ?`, [...values, paging.limit, paging.offset]);
    return paging.page(items.map(row => ({ ...row, actions: ['read'] })), total, ['read']);
  }
  const requestedStatus = c.req.query('repricing_status');
  const repricingStatus = requestedStatus === undefined ? null : enumField(requestedStatus, 'repricing_status', ['recomputed','estimated','pending','none'] as const);
  const repricingJoin = `LEFT JOIN commerce_repricing_rows h ON h.device_id=x.device_id AND h.seq=x.seq AND h.batch_revision=(
    SELECT b.batch_revision FROM commerce_repricing_rows b WHERE b.device_id=x.device_id AND b.seq=x.seq ORDER BY b.batch_revision DESC LIMIT 1)`;
  const statusFilter = repricingStatus ? " AND coalesce(h.status,'none')=?" : '';
  const filters = `WHERE ${dateFilter} AND instr(lower(x.request_id || ' ' || x.model_id || ' ' || coalesce(x.model,'')),lower(?))>0${statusFilter}`;
  const queryValues = repricingStatus ? [...values, repricingStatus] : values;
  const total = sql.get<{ n: number }>(`SELECT count(*) n FROM usage x ${repricingStatus ? repricingJoin : ''} ${filters}`, queryValues)!.n;
  const items = sql.all<Usage>(`SELECT x.device_id || '/' || x.seq id,x.request_id,x.lease_id,x.at,d.user_id,x.model_id,
    coalesce(x.model,x.model_id) model,x.input_tokens,x.output_tokens,x.cache_read_tokens,x.cache_write_tokens,x.cost_milli,x.complete,
    l.status lease_status,l.used_milli,s.id settlement_id,coalesce(s.at,cl.closed_at) settled_at,(r.rate_version_id IS NOT NULL) exact_route,
    p.rate_version_id,p.platform_revision,${rateKeys.map(key => 'p.' + key).join(',')},r.procurement_json,r.procurement_state,
    CASE WHEN h.batch_revision IS NOT NULL THEN json_object('batch_id',hb.id,'batch_revision',h.batch_revision,
      'status',h.status,'reason_code',h.reason_code,'original_charged_milli',h.original_charged_milli,'recomputed_milli',h.recomputed_milli,
      'delta_milli',h.recomputed_milli-h.original_charged_milli,'rates',json(h.rates_json),'sale_basis',json(h.sale_basis_json)) END repricing_json
    FROM usage x JOIN devices d ON d.id=x.device_id LEFT JOIN leases l ON l.id=x.lease_id
    LEFT JOIN route_runtime_usage r ON r.device_id=x.device_id AND r.seq=x.seq LEFT JOIN commerce_leases cl ON cl.lease_id=x.lease_id
    LEFT JOIN sales_rate_snapshots p ON p.model_id=x.model_id AND (p.rate_version_id=r.rate_version_id
      OR (r.rate_version_id IS NULL AND p.platform_revision=cl.platform_revision))
    LEFT JOIN ledger s ON s.id=(SELECT id FROM ledger WHERE lease_id=x.lease_id AND kind='settle' ORDER BY at,id LIMIT 1)
    ${repricingJoin}
    LEFT JOIN commerce_repricing_batches hb ON hb.revision=h.batch_revision
    ${filters} ORDER BY x.at DESC,x.device_id DESC,x.seq DESC LIMIT ? OFFSET ?`, [...queryValues, paging.limit, paging.offset]);
  const verifiedLeases = new Map<string, boolean>();
  return paging.page(items.map(row => {
    const rates = measuredRates(row);
    const settled = attributedUsage(sql, row, verifiedLeases);
    return { id: row.id, request_id: row.request_id, lease_id: row.lease_id, settlement_id: row.settlement_id,
      settled_at: row.settled_at, at: row.at, user_id: row.user_id, model_id: row.model_id, model: row.model,
      input_tokens: row.input_tokens, output_tokens: row.output_tokens, cache_read_tokens: row.cache_read_tokens,
      cache_write_tokens: row.cache_write_tokens, cost_milli: row.cost_milli, charged_milli: settled ? row.cost_milli : null,
      settlement_status: settled ? 'settled' : row.lease_status === 'active' ? 'pending' : 'unverified',
      rate_version_id: rates ? row.rate_version_id : null, platform_revision: rates ? row.platform_revision : null,
      rates, rounding: rates ? 'ceil_milli_per_request' : null, repricing: row.repricing_json ? JSON.parse(row.repricing_json) : null, actions: ['read'],
      ...(platform && { procurement: linkedExpense(store, row.procurement_json, row.procurement_state) }) };
  }), total, ['read']);
}
