import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json, operation } from './api';
import { adjustExpenseInventory, alignInventory, expenseCostView, initializeChannelBasis,
  rechargeBatchView, recordExpenseCost, recordRechargeLot, type SupplierReconciliation } from './channel-cost-basis';
import { iso } from './credentials';
import { int, platformActor, type ManagementOptions } from './management';
import { boundPage, conflict, currencyCode, replay, requirePlatformAdmin, routeId, strictObject } from './routing-http';
import type { RouteProcurementCharge } from './route-runtime-usage';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;
type Kind = 'recharge' | 'balance_observation' | 'expense';
type Account = { account_id: string; label: string; funding_id: string; status: string };
type Entry = { id: string; funding_id: string; account_id: string; currency: string; kind: Kind; amount_micro: number;
  reference: string; note: string; recorded_at: string; source: 'manual' | 'upstream' | 'routing' };
type Draft = Pick<Entry, 'currency' | 'kind' | 'amount_micro' | 'reference' | 'note'>;
type EntryDetails = { paidCnyMicro?: number; route?: RouteProcurementCharge };
const actions = ['read', 'recharge', 'record_balance', 'record_expense'] as const;
const entryColumns = `l.id, l.funding_id, l.account_id, w.currency, l.kind, l.amount_micro, l.reference, l.note, l.recorded_at,
  CASE l.recorded_by WHEN 'system:balance' THEN 'upstream' WHEN 'system:routing' THEN 'routing' ELSE 'manual' END AS source`;
const accountColumns = 'account_id, name AS label, coalesce(funding_id,account_id) AS funding_id, status';

function readAccount(sql: Reader, providerId: string, accountId: string) {
  const account = sql.get<Account>(`SELECT ${accountColumns} FROM provider_accounts WHERE provider_id = ? AND account_id = ?`, [providerId, accountId]);
  if (!account) throw new ApiError('not_found');
  return account;
}

function wallet(sql: Reader, funding: string) {
  const currency = sql.get<{ currency: string }>('SELECT currency FROM channel_wallets WHERE funding_id = ?', [funding])?.currency ?? null;
  const observed = sql.get<{ seq: number; amount_micro: number; recorded_at: string }>(`SELECT seq, amount_micro, recorded_at
    FROM channel_ledger WHERE funding_id = ? AND kind = 'balance_observation' ORDER BY seq DESC LIMIT 1`, [funding]);
  const totals = sql.get<{ credited_micro: number; spent_micro: number; since_credit: number; since_expense: number }>(`SELECT
    coalesce(sum(l.amount_micro) FILTER (WHERE l.kind='recharge'), 0) AS credited_micro,
    coalesce(sum(coalesce(r.actual_amount_micro,l.amount_micro)) FILTER (WHERE l.kind='expense'), 0) AS spent_micro,
    coalesce(sum(l.amount_micro) FILTER (WHERE l.kind='recharge' AND l.seq>?), 0) AS since_credit,
    coalesce(sum(coalesce(r.actual_amount_micro,l.amount_micro)) FILTER (WHERE l.kind='expense' AND l.seq>?), 0) AS since_expense
    FROM channel_ledger l LEFT JOIN channel_expense_reconciliations r ON r.expense_id=l.id
    WHERE l.funding_id = ?`, [observed?.seq ?? 0, observed?.seq ?? 0, funding])!;
  const balance = observed ? observed.amount_micro + (totals.since_credit - totals.since_expense) : null;
  if (!Number.isSafeInteger(totals.credited_micro) || !Number.isSafeInteger(totals.spent_micro) ||
      (balance !== null && !Number.isSafeInteger(balance))) throw conflict('wallet_total_out_of_range');
  return { currency, balance_micro: balance, observed_balance_micro: observed?.amount_micro ?? null,
    observed_at: observed?.recorded_at ?? null, credited_micro: totals.credited_micro, spent_micro: totals.spent_micro };
}

function entryView(sql: Reader, entry: Entry) {
  if (entry.kind === 'recharge') {
    const batch = rechargeBatchView(sql, entry.id);
    return { ...entry, ...(batch && { recharge_batch: batch }) };
  }
  if (entry.kind !== 'expense') return entry;
  return expenseEntryView(entry, expenseCostView(sql, entry));
}

function expenseEntryView(entry: Entry, { cost_basis, reconciliation }: ReturnType<typeof expenseCostView>) {
  return { ...entry, cost_basis, reconciliation, actions: reconciliation ? ['read_cost'] : ['read_cost', 'reconcile'] };
}

function getExpense(sql: Reader, provider: string, entry: string) {
  const row = sql.get<Entry & { seq: number }>(`SELECT ${entryColumns},l.seq FROM channel_ledger l JOIN channel_wallets w ON w.funding_id=l.funding_id
    WHERE l.id=? AND l.kind='expense' AND EXISTS(SELECT 1 FROM provider_accounts a
      WHERE a.provider_id=? AND (a.account_id=l.account_id OR coalesce(a.funding_id,a.account_id)=l.funding_id))`, [entry, provider]);
  if (!row) throw new ApiError('not_found');
  return row;
}

function expenseView(sql: Reader, expense: Entry) {
  const cost = expenseCostView(sql, expense);
  return { entry: expenseEntryView(expense, cost), allocations: cost.allocations, route: cost.route };
}

/** Shared by manual channel bookkeeping and a verified procurement charge. No funds are transferred here. */
export function appendChannelEntry(sql: Transaction, providerId: string, accountId: string, actor: string, at: number, draft: Draft,
  details: EntryDetails = {}) {
  const account = readAccount(sql, providerId, accountId);
  const currency = currencyCode(draft.currency, 'currency');
  const amount = int(draft.amount_micro, 'amount_micro', draft.kind === 'expense' || draft.kind === 'balance_observation' ? 0 : 1);
  const previous = sql.get<Entry>(`SELECT ${entryColumns} FROM channel_ledger l JOIN channel_wallets w ON w.funding_id=l.funding_id
    WHERE l.funding_id=? AND l.kind=? AND l.reference=?`, [account.funding_id, draft.kind, draft.reference]);
  if (previous) {
    if (previous.currency !== currency || previous.amount_micro !== amount || previous.note !== draft.note ||
      (draft.kind === 'recharge' && (rechargeBatchView(sql, previous.id)?.paid_cny_micro ?? null) !== (details.paidCnyMicro ?? null))) {
      throw conflict('channel_reference_reused');
    }
    return { entry: entryView(sql, previous), created: false };
  }
  const now = iso(at);
  sql.run('INSERT OR IGNORE INTO channel_wallets (funding_id,currency,created_at) VALUES (?,?,?)', [account.funding_id, currency, now]);
  if (sql.get<{ currency: string }>('SELECT currency FROM channel_wallets WHERE funding_id=?', [account.funding_id])?.currency !== currency) {
    throw conflict('channel_currency_mismatch');
  }
  const before = wallet(sql, account.funding_id);
  const opening = before.balance_micro ?? before.credited_micro - before.spent_micro;
  initializeChannelBasis(sql, account.funding_id, opening);
  const source = actor === 'system:balance' ? 'upstream' : actor === 'system:routing' ? 'routing' : 'manual';
  const entry: Entry = { ...draft, id: `cle_${ulid()}`, funding_id: account.funding_id, account_id: accountId, recorded_at: now, source };
  sql.run(`INSERT INTO channel_ledger (id,funding_id,account_id,kind,amount_micro,reference,note,recorded_by,recorded_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, [entry.id, entry.funding_id, entry.account_id, entry.kind, entry.amount_micro, entry.reference, entry.note, actor, now]);
  if (draft.kind === 'recharge') recordRechargeLot(sql, account.funding_id, entry.id, amount, details.paidCnyMicro ?? null, -opening);
  else if (draft.kind === 'expense') recordExpenseCost(sql, account.funding_id, entry.id, amount, details.route);
  else alignInventory(sql, account.funding_id, entry.id, amount, 'observation');
  wallet(sql, account.funding_id);
  sql.run('INSERT INTO platform_audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
    [`aud_${ulid()}`, actor, `channel_ledger.${draft.kind}`, entry.id, JSON.stringify({ provider_id: providerId, account_id: accountId,
      funding_id: account.funding_id, currency, amount_micro: amount, reference: draft.reference,
      ...(details.paidCnyMicro !== undefined && { paid_cny_micro: details.paidCnyMicro }) }), now]);
  return { entry: entryView(sql, entry), created: true };
}

export function postRouteExpense(sql: Transaction, charge: RouteProcurementCharge, at: number) {
  return appendChannelEntry(sql, charge.provider_id, charge.account_id, 'system:routing', at, {
    kind: 'expense', currency: charge.currency, amount_micro: Number(charge.amount_micro),
    reference: [charge.tenant_id, charge.device_id, charge.request_id, charge.attempt_id].join('/'),
    note: `采购报价 ${charge.quote_id}@${charge.quote_revision}`,
  }, { route: charge });
}

export function channelLedgerRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const base = '/v1/platform/providers/:provider_id/channel-ledger';
  const providerId = (c: Context) => routeId(c.req.param('provider_id'), 'provider_id');
  app.get(base, (c) => {
    const actor = platformActor(store, c, opts.now());
    const provider = providerId(c);
    if (!store.system.get('SELECT 1 FROM providers WHERE id=?', [provider])) throw new ApiError('not_found');
    const filter = c.req.query('account_id');
    const accounts = filter === undefined
      ? store.system.all<Account>(`SELECT ${accountColumns} FROM provider_accounts WHERE provider_id=? ORDER BY account_id`, [provider])
      : [readAccount(store.system, provider, routeId(filter, 'account_id'))];
    const fundings = JSON.stringify([...new Set(accounts.map(({ funding_id }) => funding_id))]);
    const page = boundPage(c, opts.codeSecret, actor, { provider, account_id: filter ?? null });
    const where = 'WHERE l.funding_id IN (SELECT value FROM json_each(?))';
    const join = 'FROM channel_ledger l JOIN channel_wallets w ON w.funding_id=l.funding_id';
    const total = store.system.get<{ n: number }>(`SELECT count(*) AS n FROM channel_ledger l ${where}`, [fundings])!.n;
    const entries = store.system.all<Entry>(`SELECT ${entryColumns} ${join} ${where} ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
      [fundings, page.limit, page.offset]);
    const balances = new Map<string, ReturnType<typeof wallet>>();
    const result = accounts.map((account) => {
      if (!balances.has(account.funding_id)) balances.set(account.funding_id, wallet(store.system, account.funding_id));
      return { ...account, ...balances.get(account.funding_id)!, actions: [...actions, 'read_procurement_default'] };
    });
    return c.json({ accounts: result, ...page.page(entries.map(entry => entryView(store.system, entry)), total, accounts.length ? actions : ['read']) });
  });

  const write = (kind: Kind) => async (c: Context) => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const provider = providerId(c);
    const amountField = kind === 'balance_observation' ? 'balance_micro' : 'amount_micro';
    const body = strictObject(await json(c), 'body', ['account_id', 'currency', amountField, 'reference', 'note',
      ...(kind === 'recharge' ? ['paid_cny_micro'] : [])]);
    const account = routeId(body.account_id, 'account_id');
    const draft = { kind, currency: currencyCode(body.currency, 'currency'), amount_micro: int(body[amountField], amountField, kind === 'balance_observation' ? 0 : 1),
      reference: field(body.reference, 'reference', 128), note: field(body.note, 'note', 512) };
    if (kind === 'balance_observation' && draft.reference.startsWith('bobs_')) throw new ApiError('invalid', { fields: ['reference'] });
    const paid = body.paid_cny_micro === undefined ? undefined : int(body.paid_cny_micro, 'paid_cny_micro', 1);
    const op = operation(c, opts.codeSecret, at, actor, paid === undefined ? [account, draft] : [account, draft, paid]);
    return store.system.write((sql) => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const { entry, created } = appendChannelEntry(sql, provider, account, actor, at, draft, { paidCnyMicro: paid });
      return op.complete(sql, { status: created ? 201 : 200, payload: entry });
    });
  };
  app.post(base + '/recharges', write('recharge'));
  app.post(base + '/observations', write('balance_observation'));
  app.post(base + '/expenses', write('expense'));
  app.get(base + '/expenses/:entry_id/cost', c => {
    platformActor(store, c, opts.now());
    const { seq: _seq, ...entry } = getExpense(store.system, providerId(c), routeId(c.req.param('entry_id'), 'entry_id'));
    return c.json(expenseView(store.system, entry));
  });
  app.post(base + '/expenses/:entry_id/reconcile', async c => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const provider = providerId(c);
    const entryId = routeId(c.req.param('entry_id'), 'entry_id');
    const body = strictObject(await json(c), 'body', ['actual_amount_micro', 'actual_cny_micro', 'reference', 'note']);
    const draft = { actual_amount_micro: int(body.actual_amount_micro, 'actual_amount_micro'),
      actual_cny_micro: body.actual_cny_micro == null ? null : int(body.actual_cny_micro, 'actual_cny_micro'),
      reference: field(body.reference, 'reference', 128), note: field(body.note, 'note', 512) };
    const op = operation(c, opts.codeSecret, at, actor, [entryId, draft]);
    if (!op.key) invalid('Idempotency-Key');
    return store.system.write(sql => {
      requirePlatformAdmin(sql, actor);
      const cached = replay(op, sql);
      if (cached) return cached;
      const row = getExpense(sql, provider, entryId);
      const { seq: _seq, ...entry } = row;
      const previous = sql.get<SupplierReconciliation>('SELECT * FROM channel_expense_reconciliations WHERE expense_id=?', [entryId]);
      if (previous) {
        if (Object.entries(draft).some(([key, value]) => previous[key as keyof SupplierReconciliation] !== value)) {
          throw conflict('channel_expense_already_reconciled');
        }
        return op.complete(sql, { status: 200, payload: expenseView(sql, entry) });
      }
      if (sql.get('SELECT 1 FROM channel_expense_reconciliations WHERE funding_id=? AND reference=?', [row.funding_id, draft.reference])) {
        throw conflict('channel_bill_reference_reused');
      }
      const before = wallet(sql, row.funding_id);
      initializeChannelBasis(sql, row.funding_id, before.balance_micro ?? before.credited_micro - before.spent_micro);
      adjustExpenseInventory(sql, row, draft.actual_amount_micro);
      sql.run(`INSERT INTO channel_expense_reconciliations (expense_id,funding_id,actual_amount_micro,actual_cny_micro,reference,note,reconciled_by,reconciled_at)
        VALUES (?,?,?,?,?,?,?,?)`, [entryId, row.funding_id, draft.actual_amount_micro, draft.actual_cny_micro, draft.reference, draft.note, actor, iso(at)]);
      const after = wallet(sql, row.funding_id);
      alignInventory(sql, row.funding_id, entryId, Math.max(0, after.balance_micro ?? after.credited_micro - after.spent_micro), 'reconciliation');
      sql.run('INSERT INTO platform_audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
        [`aud_${ulid()}`, actor, 'channel_ledger.expense.reconcile', entryId, JSON.stringify({ provider_id: provider,
          funding_id: row.funding_id, estimated_amount_micro: row.amount_micro, ...draft }), iso(at)]);
      return op.complete(sql, { status: 200, payload: expenseView(sql, entry) });
    });
  });
}
