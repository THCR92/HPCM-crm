-- Delivery, dispatch and pickup (Tyler 2026-12-23, Priority 9).
-- Adds only: new tables, new columns, new settings and permissions. Existing orders keep their
-- one pickup or delivery; past hand-offs are copied in as completed shipments.

-- ---- saved job sites (the customer's addresses, job site kind) ------------------------------
ALTER TABLE customer_addresses
  ADD COLUMN IF NOT EXISTS project_name      text,
  ADD COLUMN IF NOT EXISTS contact_name      text,
  ADD COLUMN IF NOT EXISTS contact_phone     text,
  ADD COLUMN IF NOT EXISTS contact_email     text,
  ADD COLUMN IF NOT EXISTS lat               numeric(9,6),
  ADD COLUMN IF NOT EXISTS lon               numeric(9,6),
  ADD COLUMN IF NOT EXISTS instructions      text,
  ADD COLUMN IF NOT EXISTS gate_notes        text,
  ADD COLUMN IF NOT EXISTS road_restrictions text,
  ADD COLUMN IF NOT EXISTS vehicle_access    text,
  ADD COLUMN IF NOT EXISTS unloading         text CHECK (unloading IS NULL OR unloading IN ('customer', 'hpcm', 'shared', 'other')),
  ADD COLUMN IF NOT EXISTS forklift          boolean,
  ADD COLUMN IF NOT EXISTS crane             boolean,
  ADD COLUMN IF NOT EXISTS max_length_ft     numeric(6,1),
  ADD COLUMN IF NOT EXISTS staging_notes     text,
  ADD COLUMN IF NOT EXISTS special_handling  text,
  ADD COLUMN IF NOT EXISTS active            boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at        timestamptz NOT NULL DEFAULT now();

-- People a customer allows to pick up for them.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS pickup_contacts text;
-- How the customer wants delivery news: email (default) or none.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS delivery_notices text NOT NULL DEFAULT 'email'
  CHECK (delivery_notices IN ('email', 'none'));

-- ---- equipment and drivers ----------------------------------------------------------------
-- Every capacity field is blank until someone enters it from the maker's papers and an
-- authorized person marks it checked. The CRM never fills these in.
CREATE TABLE IF NOT EXISTS vehicles (
  vehicle_id        serial PRIMARY KEY,
  kind              text NOT NULL CHECK (kind IN ('truck', 'trailer', 'other')),
  name              text NOT NULL,
  unit_no           text,
  make_model        text,
  plate             text,
  vin               text,
  deck_length_ft    numeric(6,2),
  deck_width_ft     numeric(6,2),
  payload_lb        numeric(9,0),
  gvwr_lb           numeric(9,0),
  gcwr_lb           numeric(9,0),
  tow_rating_lb     numeric(9,0),
  max_load_length_ft numeric(6,1),
  restrictions      text,
  cost_per_mile     numeric(8,3),            -- operating cost per mile
  mile_rate_includes_fuel   boolean NOT NULL DEFAULT false,
  mile_rate_includes_driver boolean NOT NULL DEFAULT false,
  specs_checked_by  text,
  specs_checked_at  timestamptz,
  notes             text,
  active            boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS vehicle_downtime (
  downtime_id  serial PRIMARY KEY,
  vehicle_id   integer NOT NULL REFERENCES vehicles ON DELETE CASCADE,
  starts_on    date NOT NULL,
  ends_on      date NOT NULL,
  reason       text NOT NULL,
  created_by   text,
  CHECK (ends_on >= starts_on)
);
CREATE TABLE IF NOT EXISTS drivers (
  driver_id    serial PRIMARY KEY,
  name         text NOT NULL,
  user_id      integer REFERENCES users ON DELETE SET NULL,
  phone        text,
  license_class text,
  license_expires date,
  medical_expires date,
  notes        text,
  active       boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS vehicle_drivers (
  vehicle_id   integer NOT NULL REFERENCES vehicles ON DELETE CASCADE,
  driver_id    integer NOT NULL REFERENCES drivers ON DELETE CASCADE,
  PRIMARY KEY (vehicle_id, driver_id)
);

-- ---- dispatch runs (one truck, one driver, one or more stops) -----------------------------
CREATE TABLE IF NOT EXISTS dispatch_runs (
  run_id        serial PRIMARY KEY,
  run_date      date NOT NULL,
  depart_at     time,
  return_est    time,
  driver_id     integer REFERENCES drivers,
  truck_id      integer REFERENCES vehicles,
  trailer_id    integer REFERENCES vehicles,
  status        text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'loading', 'out', 'done', 'cancelled')),
  planned_miles numeric(8,1),
  planned_minutes integer,
  route_detail  jsonb,
  started_at    timestamptz,
  finished_at   timestamptz,
  start_odometer numeric(9,1),
  end_odometer  numeric(9,1),
  actual_miles  numeric(8,1),
  fuel_cost     numeric(10,2),
  other_cost    numeric(10,2),
  reviewed_by   text,                 -- a person checked the load, truck and route
  reviewed_at   timestamptz,
  notes         text,
  version       integer NOT NULL DEFAULT 0,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---- shipments (one pickup, delivery, freight or run on site of part or all of an order) ---
CREATE TABLE IF NOT EXISTS shipments (
  shipment_id     serial PRIMARY KEY,
  order_id        bigint NOT NULL REFERENCES orders,
  ship_no         integer NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('pickup', 'local_delivery', 'regional_delivery', 'freight', 'run_on_site')),
  status          text NOT NULL DEFAULT 'planned'
                  CHECK (status IN ('planned', 'scheduled', 'loaded', 'out', 'arrived', 'delivered', 'picked_up', 'failed', 'cancelled')),
  address_id      integer REFERENCES customer_addresses,
  address_text    text,
  site            jsonb,                 -- the job site details as they were (kept once done)
  lat             numeric(9,6),
  lon             numeric(9,6),
  miles           numeric(8,1),          -- one way from the shop
  contact_name    text,
  contact_phone   text,
  contact_email   text,
  instructions    text,
  requested_on    date,
  appt_on         date,
  window_start    time,
  window_end      time,
  appt_status     text NOT NULL DEFAULT 'none' CHECK (appt_status IN ('none', 'requested', 'confirmed')),
  run_id          integer REFERENCES dispatch_runs ON DELETE SET NULL,
  stop_seq        integer,
  staging_location text,
  carrier         text,
  tracking_no     text,
  freight_cost    numeric(10,2),
  unloading_cost  numeric(10,2),
  arrived_at      timestamptz,
  done_at         timestamptz,
  done_by         text,
  recipient_name  text,
  recipient_id    text,
  signature       text,                  -- PNG data URL drawn on the screen
  failed_reason   text,
  notes           text,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, ship_no)
);
CREATE INDEX IF NOT EXISTS shipments_run ON shipments (run_id);
CREATE INDEX IF NOT EXISTS shipments_order ON shipments (order_id);

-- Bundles on a shipment. A bundle is on one live shipment at a time.
CREATE TABLE IF NOT EXISTS shipment_bundles (
  shipment_id  integer NOT NULL REFERENCES shipments ON DELETE CASCADE,
  bundle_id    bigint NOT NULL REFERENCES order_bundles ON DELETE CASCADE,
  live         boolean NOT NULL DEFAULT true,
  staged_at    timestamptz, staged_by text,
  loaded_at    timestamptz, loaded_by text,
  done_at      timestamptz, done_by text,      -- delivered or picked up
  PRIMARY KEY (shipment_id, bundle_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS shipment_bundles_one_live ON shipment_bundles (bundle_id) WHERE live;

ALTER TABLE order_bundles
  ADD COLUMN IF NOT EXISTS location     text,
  ADD COLUMN IF NOT EXISTS est_weight_lb numeric(9,1),
  ADD COLUMN IF NOT EXISTS dims         text,
  ADD COLUMN IF NOT EXISTS work_order_id integer;

CREATE TABLE IF NOT EXISTS bundle_events (
  event_id     bigserial PRIMARY KEY,
  bundle_id    bigint,
  shipment_id  integer,
  action       text NOT NULL,
  detail       text,
  performed_by text,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS shipment_photos (
  photo_id     bigserial PRIMARY KEY,
  shipment_id  integer NOT NULL REFERENCES shipments ON DELETE CASCADE,
  kind         text NOT NULL DEFAULT 'delivery' CHECK (kind IN ('delivery', 'pickup', 'load', 'damage')),
  content_type text NOT NULL,
  data         bytea NOT NULL,
  uploaded_by  text,
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS shipment_exceptions (
  exception_id serial PRIMARY KEY,
  shipment_id  integer NOT NULL REFERENCES shipments ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('customer_unavailable', 'inaccessible', 'weather', 'equipment', 'damage', 'missing', 'shortage', 'rescheduled', 'other')),
  note         text,
  reported_by  text,
  reported_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  resolved_by  text
);
-- Phone saves sent twice (poor signal) are done once.
CREATE TABLE IF NOT EXISTS shipment_submissions (
  token        uuid PRIMARY KEY,
  shipment_id  integer NOT NULL,
  action       text NOT NULL,
  result       jsonb,
  saved_at     timestamptz NOT NULL DEFAULT now()
);
-- Customer delivery news, once each.
CREATE TABLE IF NOT EXISTS shipment_notices (
  notice_id    serial PRIMARY KEY,
  shipment_id  integer NOT NULL REFERENCES shipments ON DELETE CASCADE,
  kind         text NOT NULL,
  dedupe       text NOT NULL,
  sent_to      text,
  status       text NOT NULL,           -- sent, held (notices off), no_email, failed
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, kind, dedupe)
);

-- ---- settings and permissions -------------------------------------------------------------
INSERT INTO app_settings (key, value) VALUES
  ('delivery_auto_max_miles', '300'),     -- farther than this, the office prices it
  ('dispatch_notices', ''),               -- blank = off (nothing emailed); else a comma list
  ('driver_cost_per_hour', ''),           -- blank = the labor rate from Cost setup
  ('fuel_cost_per_mile', ''),
  ('dispatch_load_minutes', '30'),
  ('dispatch_unload_minutes', '30')
ON CONFLICT (key) DO NOTHING;

UPDATE users SET permissions = array_append(permissions, 'dispatch')
  WHERE role = 'manager' AND NOT ('dispatch' = ANY (permissions));
UPDATE users SET permissions = array_append(permissions, 'driver')
  WHERE role IN ('manager', 'production') AND NOT ('driver' = ANY (permissions));

-- ---- existing hand-offs become completed shipments ----------------------------------------
INSERT INTO shipments (order_id, ship_no, kind, status, address_text, done_at, done_by, recipient_name, notes, created_by, created_at, miles)
SELECT o.order_id, 1,
       CASE WHEN o.handoff_method = 'delivery' THEN (CASE WHEN o.fulfillment::text = 'run_on_site' THEN 'run_on_site' ELSE 'local_delivery' END) ELSE 'pickup' END,
       CASE WHEN o.handoff_method = 'delivery' THEN 'delivered' ELSE 'picked_up' END,
       o.job_address_text, o.handed_off_at, o.handed_off_by, o.received_by, o.handoff_note, 'Copied from the order', o.handed_off_at, o.delivery_miles
FROM orders o
WHERE o.handed_off_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.order_id);
INSERT INTO shipment_bundles (shipment_id, bundle_id, live, done_at, done_by)
SELECT s.shipment_id, b.bundle_id, true, s.done_at, s.done_by
FROM shipments s JOIN order_items oi ON oi.order_id = s.order_id JOIN order_bundles b ON b.order_item_id = oi.order_item_id
WHERE s.created_by = 'Copied from the order'
ON CONFLICT DO NOTHING;
