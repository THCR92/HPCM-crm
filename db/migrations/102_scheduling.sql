-- Production capacity and scheduling (Tyler 2026-12-23, Priority 7).
-- Builds on work centers and work orders: machine setup and speeds, working hours, holidays,
-- maintenance and breakdowns, scheduled time on the calendar, time tracking on work orders,
-- and requested / estimated / promised completion dates on orders. Nothing existing is removed.
-- Speeds and times are NOT filled in: they're blank until someone enters the real numbers, and
-- the screens say so.

-- ---- work centers: the machine and how it runs ---------------------------------------
ALTER TABLE work_centers
  ADD COLUMN IF NOT EXISTS equipment_id text,              -- serial / asset tag
  ADD COLUMN IF NOT EXISTS machine_group text,             -- centers on one physical machine share it: never two jobs at once
  ADD COLUMN IF NOT EXISTS department text,
  ADD COLUMN IF NOT EXISTS on_site boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS gauge_ids integer[],            -- gauges it can run (blank = not set)
  ADD COLUMN IF NOT EXISTS min_width_in numeric(8,3),
  ADD COLUMN IF NOT EXISTS max_width_in numeric(8,3),
  ADD COLUMN IF NOT EXISTS min_length_in numeric(9,3),
  ADD COLUMN IF NOT EXISTS max_length_in numeric(9,3),
  ADD COLUMN IF NOT EXISTS setup_min numeric(8,2),          -- once per work order
  ADD COLUMN IF NOT EXISTS tooling_change_min numeric(8,2), -- each change of profile / tooling
  ADD COLUMN IF NOT EXISTS coil_change_min numeric(8,2),    -- each coil (color + gauge + width) after the first
  ADD COLUMN IF NOT EXISTS color_change_min numeric(8,2),   -- each color after the first
  ADD COLUMN IF NOT EXISTS cleanup_min numeric(8,2),
  ADD COLUMN IF NOT EXISTS handling_min_per_line numeric(8,2),
  ADD COLUMN IF NOT EXISTS qc_min numeric(8,2),
  ADD COLUMN IF NOT EXISTS pack_min numeric(8,2),
  ADD COLUMN IF NOT EXISTS downtime_pct numeric(5,2),       -- expected downtime, added on top
  ADD COLUMN IF NOT EXISTS efficiency_pct numeric(5,2),     -- 100 = runs at the speeds below
  ADD COLUMN IF NOT EXISTS operators_needed integer,
  ADD COLUMN IF NOT EXISTS updated_by text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;
UPDATE work_centers SET machine_group = code WHERE machine_group IS NULL;
ALTER TABLE work_centers ALTER COLUMN machine_group SET NOT NULL;

-- The kinds of center Tyler listed that aren't here yet. Not used for routing until someone sends
-- lines there. On-site roll-forming is the same SSQ2 MultiPro in the trailer, so it shares its group.
INSERT INTO work_centers (code, name, kind, machine, uses_coil, active, sort_order, machine_group, on_site)
SELECT v.code, v.name, v.kind, v.machine, v.uses_coil, true, v.sort_order, COALESCE(v.grp, v.code), v.on_site
FROM (VALUES
  ('ONSITE', 'On-site roll-forming (SSQ2 in the trailer)', 'machine', 'SSQ2 MultiPro', true, 15, 'SS', true),
  ('SLIT', 'Slitting', 'machine', 'Slitter', true, 55, NULL, false),
  ('PACK', 'Packaging and staging', 'bench', NULL, false, 90, NULL, false)
) AS v(code, name, kind, machine, uses_coil, sort_order, grp, on_site)
WHERE NOT EXISTS (SELECT 1 FROM work_centers w WHERE w.code = v.code);
UPDATE work_centers SET department = CASE kind WHEN 'warehouse' THEN 'Warehouse' WHEN 'bench' THEN 'Shipping' ELSE 'Production' END
 WHERE department IS NULL;

-- Speeds: the estimating formula for each process. A row for a center applies to a profile, an
-- item, or a kind of item (most specific wins). Every number is optional; a line with no speed
-- shows "speed not set" and needs its time typed in.
CREATE TABLE IF NOT EXISTS work_center_speeds (
  speed_id        serial PRIMARY KEY,
  work_center_id  integer NOT NULL REFERENCES work_centers ON DELETE CASCADE,
  profile_id      integer REFERENCES panel_profiles,
  product_id      integer REFERENCES products,
  category        text,
  ft_per_min      numeric(9,3) CHECK (ft_per_min > 0),      -- running speed, feet of panel or coil a minute
  sec_per_piece   numeric(9,2) CHECK (sec_per_piece >= 0),   -- cut, stack, handle each piece
  sec_per_bend    numeric(9,2) CHECK (sec_per_bend >= 0),    -- brake / folder, each bend of each piece
  min_per_line    numeric(9,2) CHECK (min_per_line >= 0),    -- fixed time each order line (layout, a drawing)
  note            text,
  updated_by      text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS work_center_speeds_one ON work_center_speeds
  (work_center_id, COALESCE(profile_id, 0), COALESCE(product_id, 0), COALESCE(category, ''));

-- Working hours: one row per shift per weekday (0 = Sunday). A center with none uses the shop's.
CREATE TABLE IF NOT EXISTS work_hours (
  hours_id        serial PRIMARY KEY,
  work_center_id  integer REFERENCES work_centers ON DELETE CASCADE,   -- NULL = the shop's hours
  weekday         smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  starts          time NOT NULL,
  ends            time NOT NULL CHECK (ends > starts),
  label           text
);
-- The shop's hours start as weekdays 7:00 to 3:30 so the calendar has something to work with.
-- They're marked as a starting guess on the setup page until someone saves real ones.
INSERT INTO work_hours (work_center_id, weekday, starts, ends, label)
SELECT NULL, d, '07:00', '15:30', 'Day shift (starting guess)' FROM generate_series(1, 5) d
WHERE NOT EXISTS (SELECT 1 FROM work_hours WHERE work_center_id IS NULL);

CREATE TABLE IF NOT EXISTS shop_holidays (
  day   date PRIMARY KEY,
  name  text NOT NULL
);

-- Maintenance, breakdowns and other time a machine can't be used.
CREATE TABLE IF NOT EXISTS work_center_downtime (
  downtime_id     serial PRIMARY KEY,
  work_center_id  integer NOT NULL REFERENCES work_centers ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('maintenance', 'breakdown', 'unavailable')),
  category        text,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz,                     -- NULL: a breakdown still going on
  reason          text NOT NULL,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  ended_by        text,
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK (ends_at IS NOT NULL OR kind = 'breakdown')
);

CREATE TABLE IF NOT EXISTS downtime_reasons (
  code   text PRIMARY KEY,
  label  text NOT NULL,
  sort   integer NOT NULL DEFAULT 0
);
INSERT INTO downtime_reasons (code, label, sort) VALUES
  ('breakdown', 'Machine broke down', 1), ('jam', 'Jam or misfeed', 2), ('tooling', 'Tooling problem', 3),
  ('coil', 'Coil problem', 4), ('waiting_material', 'Waiting for material', 5), ('waiting_info', 'Waiting for information', 6),
  ('no_operator', 'No operator', 7), ('power', 'Power or air', 8), ('maintenance', 'Maintenance', 9), ('other', 'Other', 10)
ON CONFLICT (code) DO NOTHING;

-- ---- work orders: estimate, priority, scheduled time, time worked ---------------------
ALTER TABLE work_orders
  ADD COLUMN IF NOT EXISTS est_minutes numeric(10,1),       -- worked out from the speeds
  ADD COLUMN IF NOT EXISTS est_detail jsonb,
  ADD COLUMN IF NOT EXISTS est_at timestamptz,
  ADD COLUMN IF NOT EXISTS manual_minutes numeric(10,1),    -- typed in where speeds aren't set (wins over est)
  ADD COLUMN IF NOT EXISTS priority smallint NOT NULL DEFAULT 0,  -- higher goes first in suggestions
  ADD COLUMN IF NOT EXISTS actual_minutes numeric(10,1);    -- from the time log, filled when it finishes

-- Time on the calendar. A job longer than one shift has a block per working window it fills.
CREATE TABLE IF NOT EXISTS schedule_blocks (
  block_id        serial PRIMARY KEY,
  work_order_id   integer NOT NULL REFERENCES work_orders ON DELETE CASCADE,
  work_center_id  integer NOT NULL REFERENCES work_centers,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL CHECK (ends_at > starts_at),
  firm            boolean NOT NULL DEFAULT false,   -- false = tentative (waiting on material, payment...)
  operator        text,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS schedule_blocks_center ON schedule_blocks (work_center_id, starts_at);
CREATE INDEX IF NOT EXISTS schedule_blocks_wo ON schedule_blocks (work_order_id);
-- Two people moving things at once: each schedule change bumps the work order's version, and a
-- change made from an older version is refused.
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS schedule_version integer NOT NULL DEFAULT 0;

-- What happened at the machine: running, paused, down. One open entry per work order at a time,
-- so time is never counted twice.
CREATE TABLE IF NOT EXISTS work_order_time (
  time_id         bigserial PRIMARY KEY,
  work_order_id   integer NOT NULL REFERENCES work_orders ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('run', 'paused', 'down')),
  started_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz,
  operator        text,
  reason_code     text REFERENCES downtime_reasons,
  note            text,
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS work_order_time_open ON work_order_time (work_order_id) WHERE ended_at IS NULL;

-- ---- orders: the four dates ----------------------------------------------------------
-- Requested = need_by (what the customer asked for). Estimated = worked out from the schedule.
-- Promised = what HPCM told the customer, set by a person and never changed by the system.
-- Actual = ready_at / completed_at.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS est_complete_on date,
  ADD COLUMN IF NOT EXISTS est_complete_at timestamptz,
  ADD COLUMN IF NOT EXISTS est_complete_detail jsonb,
  ADD COLUMN IF NOT EXISTS promised_on date,
  ADD COLUMN IF NOT EXISTS promised_by text,
  ADD COLUMN IF NOT EXISTS promised_at timestamptz,
  ADD COLUMN IF NOT EXISTS promised_note text;
CREATE TABLE IF NOT EXISTS order_promise_log (
  log_id      bigserial PRIMARY KEY,
  order_id    integer NOT NULL REFERENCES orders ON DELETE CASCADE,
  was         date,
  now_on      date,
  note        text,
  changed_by  text,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app_settings (key, value) VALUES
  ('schedule_buffer_days', '1'),          -- working days added to an estimated completion (packing, slack)
  ('schedule_block_short_material', ''),  -- '' = material shortages warn; 'on' = they stop a work order starting
  ('schedule_unset_minutes', '')          -- '' = jobs with no speed set have no estimate (typed in instead)
ON CONFLICT (key) DO NOTHING;

-- Who schedules: Managers move firm jobs, apply suggestions and plan maintenance; the shop sees
-- the schedule and records start / pause / downtime (they already have 'production').
UPDATE users SET permissions = array_append(permissions, 'schedule')
 WHERE role = 'manager' AND NOT ('schedule' = ANY(permissions));
