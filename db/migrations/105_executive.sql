-- Executive dashboard, business development and goals (Tyler 2026-12-23, Priority 10).
-- New tables only, plus a few customer columns. No existing data is changed.

-- Where business comes from, and who looks after the account.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS lead_source text;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS referral_partner text;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS account_manager text;

-- Markets: a city (and state), with optional ZIP codes and county, grouped into territories.
CREATE TABLE IF NOT EXISTS markets (
  market_id   serial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  city        text NOT NULL,
  state       text NOT NULL,
  county      text,
  zips        text[] NOT NULL DEFAULT '{}',
  territory   text,
  lat         numeric(9,5),
  lon         numeric(9,5),
  priority    boolean NOT NULL DEFAULT false,
  active      boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 100
);
-- HPCM's priority markets (Tyler 2026-12-23). Map points are each town's center.
INSERT INTO markets (name, city, state, county, territory, lat, lon, priority, sort_order) VALUES
  ('Cheyenne, WY',          'Cheyenne',          'WY', 'Laramie',  'Southeast Wyoming', 41.13998, -104.82025, true, 1),
  ('Laramie, WY',           'Laramie',           'WY', 'Albany',   'Southeast Wyoming', 41.31137, -105.59110, true, 2),
  ('Torrington, WY',        'Torrington',        'WY', 'Goshen',   'Southeast Wyoming', 42.06247, -104.18440, true, 3),
  ('Wheatland, WY',         'Wheatland',         'WY', 'Platte',   'Southeast Wyoming', 42.05414, -104.95301, true, 4),
  ('Pine Bluffs, WY',       'Pine Bluffs',       'WY', 'Laramie',  'Southeast Wyoming', 41.18220, -104.06910, true, 5),
  ('Rawlins, WY',           'Rawlins',           'WY', 'Carbon',   'Southeast Wyoming', 41.79107, -107.23866, true, 6),
  ('Fort Collins, CO',      'Fort Collins',      'CO', 'Larimer',  'Northern Colorado', 40.58526, -105.08442, true, 7),
  ('Loveland, CO',          'Loveland',          'CO', 'Larimer',  'Northern Colorado', 40.39776, -105.07498, true, 8),
  ('Greeley, CO',           'Greeley',           'CO', 'Weld',     'Northern Colorado', 40.42331, -104.70913, true, 9),
  ('Steamboat Springs, CO', 'Steamboat Springs', 'CO', 'Routt',    'Northern Colorado', 40.48497, -106.83172, true, 10),
  ('Sidney, NE',            'Sidney',            'NE', 'Cheyenne', 'Nebraska Panhandle', 41.14277, -102.97798, true, 11)
ON CONFLICT (name) DO NOTHING;

-- Contact history: calls, emails, visits and notes about a customer.
CREATE TABLE IF NOT EXISTS customer_activities (
  activity_id  serial PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES customers (customer_id) ON DELETE CASCADE,
  order_id     integer REFERENCES orders (order_id) ON DELETE SET NULL,
  task_id      integer,
  kind         text NOT NULL CHECK (kind IN ('call', 'email', 'visit', 'text', 'note', 'quote_follow_up')),
  note         text NOT NULL,
  outcome      text,
  done_by      text NOT NULL,
  done_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_activities_customer ON customer_activities (customer_id, done_at DESC);

-- Follow-up tasks. Nothing contacts a customer by itself: a person does, and records it.
CREATE TABLE IF NOT EXISTS follow_ups (
  task_id      serial PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES customers (customer_id) ON DELETE CASCADE,
  order_id     integer REFERENCES orders (order_id) ON DELETE SET NULL,
  title        text NOT NULL,
  assigned_to  text,
  due_on       date NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  outcome      text,
  source       text,                  -- which list it came from, e.g. 'inactive_90'
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  done_by      text,
  done_at      timestamptz
);
CREATE INDEX IF NOT EXISTS follow_ups_open ON follow_ups (status, due_on);
CREATE INDEX IF NOT EXISTS follow_ups_customer ON follow_ups (customer_id, status);

-- Goals and targets. scope narrows one (a salesperson or a market name); blank = the business.
CREATE TABLE IF NOT EXISTS goals (
  goal_id      serial PRIMARY KEY,
  metric       text NOT NULL CHECK (metric IN ('revenue', 'gross_profit', 'margin_pct', 'new_customers', 'lf_produced', 'scrap_pct', 'on_time_delivery_pct', 'market_revenue', 'salesperson_revenue')),
  period_kind  text NOT NULL CHECK (period_kind IN ('year', 'quarter', 'month')),
  period_start date NOT NULL,
  scope        text NOT NULL DEFAULT '',
  target       numeric(14,2) NOT NULL,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (metric, period_kind, period_start, scope)
);
-- How much of the year each month should bring in (seasonal weights). Missing months = equal.
CREATE TABLE IF NOT EXISTS goal_month_weights (
  year    integer NOT NULL,
  month   integer NOT NULL CHECK (month BETWEEN 1 AND 12),
  weight  numeric(8,3) NOT NULL CHECK (weight >= 0),
  PRIMARY KEY (year, month)
);

-- Exception center: the problems are worked out fresh each time from the records; this keeps
-- what people did about each one, by a key naming the problem (so it never shows twice).
CREATE TABLE IF NOT EXISTS exception_actions (
  key          text PRIMARY KEY,
  status       text NOT NULL CHECK (status IN ('acknowledged', 'assigned', 'resolved')),
  assigned_to  text,
  note         text,
  by_user      text NOT NULL,
  at           timestamptz NOT NULL DEFAULT now(),
  first_seen   timestamptz
);
CREATE TABLE IF NOT EXISTS exception_seen (
  key         text PRIMARY KEY,
  first_seen  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS exception_log (
  log_id   serial PRIMARY KEY,
  key      text NOT NULL,
  action   text NOT NULL,
  note     text,
  by_user  text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);

-- Saved filters and each person's dashboard choices.
CREATE TABLE IF NOT EXISTS saved_filters (
  filter_id  serial PRIMARY KEY,
  user_id    integer NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  page       text NOT NULL,
  name       text NOT NULL,
  query      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, page, name)
);
CREATE TABLE IF NOT EXISTS dashboard_prefs (
  user_id   integer PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
  hidden    text[] NOT NULL DEFAULT '{}'
);

-- Faster reports.
CREATE INDEX IF NOT EXISTS orders_approved_at ON orders (approved_at);
CREATE INDEX IF NOT EXISTS orders_completed_at ON orders (completed_at);
CREATE INDEX IF NOT EXISTS orders_created_at ON orders (created_at);
CREATE INDEX IF NOT EXISTS orders_customer_status ON orders (customer_id, status);
CREATE INDEX IF NOT EXISTS production_runs_run_at ON production_runs (run_at);
CREATE INDEX IF NOT EXISTS ar_docs_txn ON ar_docs (kind, txn_date);

INSERT INTO app_settings (key, value) VALUES
  ('bd_min_orders', '2'),             -- lists about a customer's habits need at least this many orders
  ('bd_high_value_quote', '5000'),    -- quotes at or above this are "high value"
  ('bd_follow_up_days', '7'),         -- open quotes older than this with no follow-up are listed
  ('exec_weekly_email', '')           -- blank = off; 'on' emails Admins a Monday summary
ON CONFLICT (key) DO NOTHING;

UPDATE users SET permissions = array_append(permissions, 'executive')
  WHERE role = 'manager' AND NOT ('executive' = ANY (permissions));
UPDATE users SET permissions = array_append(permissions, 'bizdev')
  WHERE role IN ('manager', 'sales') AND NOT ('bizdev' = ANY (permissions));
