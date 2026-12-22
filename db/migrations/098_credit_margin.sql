-- Credit and margin controls (Tyler 2026-12-22).
--
-- Credit: each customer can have an approved limit, a credit hold and a deposit they must pay
-- before work starts. Their open balance comes from QuickBooks (with the time it was read, so
-- an old number is noticed). Exposure = that balance + orders taken but not invoiced yet
-- (less any deposit invoiced or received, which is already in the balance or paid) + the new
-- order. Nothing is counted twice.
--
-- Pricing: pricing agreements give a customer a percent on list prices for one item or a
-- whole category; they replace the customer's (or their type's) premium on those lines.
--
-- Margin: an estimated cost for each line (coil footage at what the coil cost, plus freight;
-- an item's own cost; stock's average cost; flat sheet cost) plus the shop's cost per foot
-- run on each work center, against a minimum margin for the order and each category.
--
-- An order that fails a check needs an Admin or Manager to approve an exception with a
-- reason. Old orders and their prices are left as they are.

ALTER TABLE customers
    ADD COLUMN credit_hold          boolean NOT NULL DEFAULT false,
    ADD COLUMN credit_hold_reason   text,
    ADD COLUMN credit_hold_by       text,
    ADD COLUMN credit_hold_at       timestamptz,
    ADD COLUMN deposit_required_pct numeric(5,2) CHECK (deposit_required_pct > 0 AND deposit_required_pct <= 100),
    ADD COLUMN qbo_balance          numeric(12,2),
    ADD COLUMN qbo_balance_at       timestamptz,
    ADD COLUMN credit_updated_by    text,
    ADD COLUMN credit_updated_at    timestamptz;
ALTER TABLE customers ADD CONSTRAINT customers_credit_limit_ok CHECK (credit_limit IS NULL OR credit_limit >= 0);

-- Who changed a customer's credit terms, and from what.
CREATE TABLE customer_credit_log (
    log_id       bigserial PRIMARY KEY,
    customer_id  int NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    changed_by   text NOT NULL,
    changed_at   timestamptz NOT NULL DEFAULT now(),
    before       jsonb,
    after        jsonb,
    reason       text
);

CREATE TABLE pricing_agreements (
    agreement_id serial PRIMARY KEY,
    customer_id  int NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    product_id   int REFERENCES products(product_id) ON DELETE CASCADE,
    category     text,
    adjust_pct   numeric(6,2) NOT NULL CHECK (adjust_pct > -100 AND adjust_pct <= 500),
    starts_on    date NOT NULL DEFAULT current_date,
    ends_on      date,
    note         text,
    created_by   text,
    created_at   timestamptz NOT NULL DEFAULT now(),
    ended_by     text,
    ended_at     timestamptz,
    CHECK ((product_id IS NULL) <> (category IS NULL)),
    CHECK (ends_on IS NULL OR ends_on >= starts_on)
);
CREATE INDEX pricing_agreements_customer ON pricing_agreements (customer_id);

-- Per category: the lowest margin allowed on its lines.
CREATE TABLE category_rules (
    category        text PRIMARY KEY,
    min_margin_pct  numeric(5,2) CHECK (min_margin_pct >= -100 AND min_margin_pct < 100),
    updated_by      text,
    updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Cost of an item when it isn't figured from coil or stock: per pricing unit (each, sq ft, LF).
ALTER TABLE products ADD COLUMN est_unit_cost numeric(12,4) CHECK (est_unit_cost >= 0);
-- The shop's cost to run a foot of coil on a machine (labor, power, wear).
ALTER TABLE work_centers ADD COLUMN cost_per_lf numeric(10,4) CHECK (cost_per_lf >= 0);

-- What was known when an order was taken (kept for history; the check is re-run on changes).
ALTER TABLE orders
    ADD COLUMN deposit_required_pct numeric(5,2),
    ADD COLUMN est_cost             numeric(12,2),
    ADD COLUMN est_margin_pct       numeric(6,2),
    ADD COLUMN est_costed_at        timestamptz,
    -- When the full invoice was first made in QuickBooks: a balance read before then doesn't
    -- include it yet.
    ADD COLUMN qbo_invoiced_at      timestamptz;
UPDATE orders SET qbo_invoiced_at = COALESCE(qbo_synced_at, updated_at) WHERE qbo_invoice_id IS NOT NULL;

-- Exceptions an Admin or Manager approved, with why. One counts only for the order total it
-- was approved at: a change to the order needs a new one.
CREATE TABLE order_exceptions (
    exception_id  bigserial PRIMARY KEY,
    order_id      int NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
    kind          text NOT NULL CHECK (kind IN ('credit_hold', 'credit_limit', 'credit_stale', 'margin', 'deposit')),
    reason        text NOT NULL CHECK (length(trim(reason)) > 0),
    approved_by   text NOT NULL,
    approved_at   timestamptz NOT NULL DEFAULT now(),
    order_total   numeric(12,2) NOT NULL,
    details       jsonb,
    revoked_by    text,
    revoked_at    timestamptz
);
CREATE INDEX order_exceptions_order ON order_exceptions (order_id, kind);

INSERT INTO app_settings (key, value) VALUES
  ('min_margin_pct', '20'),            -- whole order, on lines with a cost
  ('freight_pct', '0'),                -- added to coil cost for freight and handling
  ('credit_stale_hours', '24')         -- a QuickBooks balance older than this needs reading again
ON CONFLICT (key) DO NOTHING;

-- Who sees costs and margins, and who sets credit terms: Admins, and Managers by default.
UPDATE users SET permissions = array_append(permissions, 'costs')
  WHERE role = 'manager' AND NOT ('costs' = ANY (permissions));
UPDATE users SET permissions = array_append(permissions, 'credit')
  WHERE role = 'manager' AND NOT ('credit' = ANY (permissions));
