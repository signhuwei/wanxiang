CREATE TABLE channel_cost_fundings (
  funding_id TEXT PRIMARY KEY REFERENCES channel_wallets(funding_id)
) STRICT;

CREATE INDEX channel_routing_expense_by_account_reference ON channel_ledger(account_id,reference)
WHERE kind='expense' AND recorded_by='system:routing';

CREATE TABLE channel_cost_lots (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  funding_id TEXT NOT NULL REFERENCES channel_wallets(funding_id),
  source_id TEXT UNIQUE REFERENCES channel_ledger(id),
  source TEXT NOT NULL CHECK (source IN ('opening','recharge','observation','reconciliation')),
  received_micro INTEGER NOT NULL CHECK (received_micro BETWEEN 1 AND 9007199254740991),
  remaining_micro INTEGER NOT NULL CHECK (remaining_micro BETWEEN 0 AND received_micro),
  paid_cny_micro INTEGER CHECK (paid_cny_micro BETWEEN 1 AND 9007199254740991),
  remaining_cny_micro INTEGER CHECK (remaining_cny_micro BETWEEN 0 AND paid_cny_micro),
  CHECK ((paid_cny_micro IS NULL) = (remaining_cny_micro IS NULL)),
  CHECK (paid_cny_micro IS NULL OR source = 'recharge')
) STRICT;
CREATE INDEX channel_cost_lots_available ON channel_cost_lots(funding_id,seq) WHERE remaining_micro > 0;

CREATE TABLE channel_expense_costs (
  expense_id TEXT PRIMARY KEY REFERENCES channel_ledger(id),
  quote_cny_micro TEXT,
  route_json TEXT CHECK (route_json IS NULL OR json_valid(route_json))
) STRICT;

CREATE TABLE channel_expense_allocations (
  expense_id TEXT NOT NULL REFERENCES channel_expense_costs(expense_id),
  lot_id TEXT NOT NULL REFERENCES channel_cost_lots(id),
  phase TEXT NOT NULL CHECK (phase IN ('estimate','adjustment')),
  amount_micro INTEGER NOT NULL CHECK (amount_micro <> 0 AND amount_micro BETWEEN -9007199254740991 AND 9007199254740991),
  cost_cny_micro INTEGER CHECK (cost_cny_micro BETWEEN -9007199254740991 AND 9007199254740991),
  PRIMARY KEY (expense_id,phase,lot_id)
) STRICT;

CREATE TABLE channel_expense_reconciliations (
  expense_id TEXT PRIMARY KEY REFERENCES channel_ledger(id),
  funding_id TEXT NOT NULL REFERENCES channel_wallets(funding_id),
  actual_amount_micro INTEGER NOT NULL CHECK (actual_amount_micro BETWEEN 0 AND 9007199254740991),
  actual_cny_micro INTEGER CHECK (actual_cny_micro BETWEEN 0 AND 9007199254740991),
  reference TEXT NOT NULL,
  note TEXT NOT NULL,
  reconciled_by TEXT NOT NULL,
  reconciled_at TEXT NOT NULL,
  UNIQUE (funding_id,reference)
) STRICT;

CREATE TRIGGER channel_cost_lot_identity_immutable
BEFORE UPDATE OF id,funding_id,source_id,source,received_micro,paid_cny_micro ON channel_cost_lots
BEGIN SELECT RAISE(ABORT, 'channel cost lot identity is immutable'); END;
CREATE TRIGGER channel_cost_lots_no_delete BEFORE DELETE ON channel_cost_lots
BEGIN SELECT RAISE(ABORT, 'channel cost lots are immutable'); END;
CREATE TRIGGER channel_expense_costs_no_update BEFORE UPDATE ON channel_expense_costs
BEGIN SELECT RAISE(ABORT, 'channel expense cost records are immutable'); END;
CREATE TRIGGER channel_expense_costs_no_delete BEFORE DELETE ON channel_expense_costs
BEGIN SELECT RAISE(ABORT, 'channel expense cost records are immutable'); END;
CREATE TRIGGER channel_expense_allocations_no_update BEFORE UPDATE ON channel_expense_allocations
BEGIN SELECT RAISE(ABORT, 'channel expense allocation records are immutable'); END;
CREATE TRIGGER channel_expense_allocations_no_delete BEFORE DELETE ON channel_expense_allocations
BEGIN SELECT RAISE(ABORT, 'channel expense allocation records are immutable'); END;
CREATE TRIGGER channel_expense_reconciliations_no_update BEFORE UPDATE ON channel_expense_reconciliations
BEGIN SELECT RAISE(ABORT, 'channel expense reconciliation records are immutable'); END;
CREATE TRIGGER channel_expense_reconciliations_no_delete BEFORE DELETE ON channel_expense_reconciliations
BEGIN SELECT RAISE(ABORT, 'channel expense reconciliation records are immutable'); END;
