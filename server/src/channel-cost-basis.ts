import { ulid } from 'ulid';
import type { RouteProcurementCharge } from './route-runtime-usage';
import { conflict } from './routing-http';
import type { Transaction } from './store';

type Reader = Pick<Transaction, 'get' | 'all'>;
type Lot = { id: string; source_id: string | null; received_micro: number; remaining_micro: number;
  paid_cny_micro: number | null; remaining_cny_micro: number | null };
type Slice = { batch_id: string; recharge_id: string | null; phase: 'estimate' | 'adjustment'; amount_micro: number;
  cost_cny_micro: number | null };
type Cost = { quote_cny_micro: string | null; route_json: string | null };
type LotSource = 'opening' | 'recharge' | 'observation' | 'reconciliation';
export type SupplierReconciliation = { actual_amount_micro: number; actual_cny_micro: number | null; reference: string; note: string;
  reconciled_at: string };

function safeMicro(amount: bigint) {
  if (amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < -BigInt(Number.MAX_SAFE_INTEGER)) throw conflict('channel_cost_out_of_range');
  return Number(amount);
}

// Keep fractions exact until posting a slice. A full withdrawal also takes the residual micro-CNY.
function prorate(cost: number | null, amount: number, units: number) {
  return cost === null ? null : safeMicro(BigInt(cost) * BigInt(amount) / BigInt(units));
}

function lot(sql: Transaction, funding: string, source: LotSource, sourceId: string | null,
  amount: number, paid: number | null = null) {
  if (amount <= 0) return;
  sql.run(`INSERT INTO channel_cost_lots (id,funding_id,source_id,source,received_micro,remaining_micro,paid_cny_micro,remaining_cny_micro)
    VALUES (?,?,?,?,?,?,?,?)`, [`lot_${ulid()}`, funding, sourceId, source, amount, amount, paid, paid]);
}

export function initializeChannelBasis(sql: Transaction, funding: string, opening: number) {
  const initialized = sql.run('INSERT OR IGNORE INTO channel_cost_fundings(funding_id) VALUES(?)', [funding]);
  if (initialized.changes) lot(sql, funding, 'opening', null, opening);
}

export function recordRechargeLot(sql: Transaction, funding: string, entry: string, amount: number, paid: number | null, offsetDebt: number) {
  lot(sql, funding, 'recharge', entry, amount, paid);
  if (offsetDebt > 0) {
    const retired = Math.min(offsetDebt, amount);
    const retiredCny = prorate(paid, retired, amount);
    sql.run('UPDATE channel_cost_lots SET remaining_micro=remaining_micro-?,remaining_cny_micro=remaining_cny_micro-? WHERE source_id=?',
      [retired, retiredCny, entry]);
  }
}

function changeLot(sql: Transaction, id: string, amount: number, cost: number | null) {
  sql.run('UPDATE channel_cost_lots SET remaining_micro=remaining_micro-?,remaining_cny_micro=remaining_cny_micro-? WHERE id=?',
    [amount, cost, id]);
}

function saveSlice(sql: Transaction, expense: string, lot: string, phase: Slice['phase'], amount: number, cost: number | null) {
  sql.run('INSERT INTO channel_expense_allocations (expense_id,lot_id,phase,amount_micro,cost_cny_micro) VALUES (?,?,?,?,?)',
    [expense, lot, phase, amount, cost]);
}

function consumeLots(sql: Transaction, funding: string, amount: number, expense?: string, phase: Slice['phase'] = 'estimate') {
  if (amount <= 0) return;
  const available = sql.all<Lot>(`SELECT id,remaining_micro,remaining_cny_micro FROM channel_cost_lots
    WHERE funding_id=? AND remaining_micro>0 ORDER BY seq`, [funding]);
  for (const row of available) {
    if (amount === 0) break;
    const used = Math.min(amount, row.remaining_micro);
    const cost = prorate(row.remaining_cny_micro, used, row.remaining_micro);
    changeLot(sql, row.id, used, cost);
    if (expense) saveSlice(sql, expense, row.id, phase, used, cost);
    amount -= used;
  }
}

export function alignInventory(sql: Transaction, funding: string, entry: string, observed: number, source: 'observation' | 'reconciliation') {
  const { total } = sql.get<{ total: number }>(`SELECT coalesce(sum(remaining_micro),0) AS total
    FROM channel_cost_lots WHERE funding_id=? AND remaining_micro>0`, [funding])!;
  if (!Number.isSafeInteger(total)) throw conflict('channel_cost_out_of_range');
  if (observed > total) lot(sql, funding, source, entry, observed - total);
  else consumeLots(sql, funding, total - observed);
}

export function recordExpenseCost(sql: Transaction, funding: string, entry: string, amount: number, route?: RouteProcurementCharge) {
  sql.run('INSERT INTO channel_expense_costs (expense_id,quote_cny_micro,route_json) VALUES (?,?,?)',
    [entry, route?.amount_cny_micro ?? null, route ? JSON.stringify(route) : null]);
  consumeLots(sql, funding, amount, entry);
}

function costRecord(sql: Reader, expense: string) {
  return sql.get<Cost>('SELECT quote_cny_micro,route_json FROM channel_expense_costs WHERE expense_id=?', [expense]);
}

function expenseAllocations(sql: Reader, expense: string) {
  return sql.all<Slice>(`SELECT l.id AS batch_id,CASE WHEN l.source='recharge' THEN l.source_id END AS recharge_id,
    a.phase,a.amount_micro,a.cost_cny_micro FROM channel_expense_allocations a JOIN channel_cost_lots l ON l.id=a.lot_id
    WHERE a.expense_id=? ORDER BY a.phase='adjustment',l.seq`, [expense]);
}

function summarize(expense: number, slices: Slice[]) {
  let allocated = 0n;
  let cny = 0n;
  let count = 0;
  for (const slice of slices) {
    if (slice.phase !== 'estimate') continue;
    if (slice.cost_cny_micro !== null) {
      allocated += BigInt(slice.amount_micro);
      cny += BigInt(slice.cost_cny_micro);
      count++;
    }
  }
  const amount = safeMicro(allocated);
  return { status: amount === expense ? 'allocated' : amount > 0 ? 'partial' : 'uncosted', allocated_micro: amount,
    unallocated_micro: Math.max(0, expense - amount), cost_cny_micro: amount > 0 || expense === 0 ? safeMicro(cny) : null,
    allocation_count: count } as const;
}

export function expenseCostView(sql: Reader, expense: { id: string; amount_micro: number }) {
  const cost = costRecord(sql, expense.id);
  const slices = expenseAllocations(sql, expense.id);
  const reconciliation = sql.get<SupplierReconciliation>(`SELECT actual_amount_micro,actual_cny_micro,reference,note,reconciled_at
    FROM channel_expense_reconciliations WHERE expense_id=?`, [expense.id]);
  const estimate = summarize(expense.amount_micro, slices);
  return { cost_basis: { ...estimate, quote_cny_micro: cost?.quote_cny_micro ?? null }, reconciliation, allocations: slices,
    route: cost?.route_json ? JSON.parse(cost.route_json) as RouteProcurementCharge : null };
}

export function rechargeBatchView(sql: Reader, entry: string) {
  const row = sql.get<Lot>(`SELECT id,received_micro,remaining_micro,paid_cny_micro,remaining_cny_micro
    FROM channel_cost_lots WHERE source_id=? AND paid_cny_micro IS NOT NULL`, [entry]);
  if (!row) return null;
  return { batch_id: row.id, received_micro: row.received_micro, remaining_micro: row.remaining_micro,
    paid_cny_micro: row.paid_cny_micro!, remaining_cny_micro: row.remaining_cny_micro!,
    rate_numerator: String(row.paid_cny_micro), rate_denominator: String(row.received_micro) };
}

export function adjustExpenseInventory(sql: Transaction, expense: { id: string; seq: number; funding_id: string; amount_micro: number }, actual: number) {
  if (!costRecord(sql, expense.id)) return;
  if (sql.get("SELECT 1 FROM channel_ledger WHERE funding_id=? AND kind='balance_observation' AND seq>? LIMIT 1", [expense.funding_id, expense.seq])) return;
  const delta = actual - expense.amount_micro;
  if (delta > 0) {
    consumeLots(sql, expense.funding_id, delta, expense.id, 'adjustment');
    return;
  }
  if (delta === 0) return;
  const slices = expenseAllocations(sql, expense.id).filter(slice => slice.phase === 'estimate').reverse();
  const atPurchase = slices.reduce((sum, slice) => sum + slice.amount_micro, 0);
  // Units outside all lots had no inventory to restore. Reverse that shortfall before touching lots.
  let restore = Math.max(0, -delta - (expense.amount_micro - atPurchase));
  for (const slice of slices) {
    if (restore === 0) break;
    const amount = Math.min(restore, slice.amount_micro);
    const cost = prorate(slice.cost_cny_micro, amount, slice.amount_micro);
    const credit = cost === null ? null : -cost;
    changeLot(sql, slice.batch_id, -amount, credit);
    saveSlice(sql, expense.id, slice.batch_id, 'adjustment', -amount, credit);
    restore -= amount;
  }
}
