-- Coil reservations (Tyler 2026-12-22). Orders hold coil footage from the time they're
-- ordered until it's cut, so the same footage isn't promised twice.
--   On hand     = coils.current_lf (the coil ledger, unchanged)
--   Reserved    = active reservations' footage not yet cut (lf - consumed_lf)
--   Available   = on hand - reserved
-- Coil on the way (coil_incoming) can be reserved too, with its expected date.
-- Runs cut from a coil use up the line's reservations (consumed_lf) in the same
-- statement that takes the footage off the coil, so footage is never taken twice;
-- undoing a run puts both back. Nothing here changes existing coil history.

ALTER TABLE coils ADD COLUMN substrate text;
ALTER TABLE products ADD COLUMN substrate text;
COMMENT ON COLUMN coils.substrate IS 'Base metal, e.g. Galvalume or Galvanized (optional)';
COMMENT ON COLUMN products.substrate IS 'Only coil on this base metal fits (blank = any)';

-- v_coils lists the coil's columns, so it's made again to show the new one.
DROP VIEW v_coils;
CREATE VIEW v_coils AS
SELECT c.*, g.gauge, col.label AS color_label, col.name AS color_name, s.name AS supplier_name
FROM coils c
JOIN gauges g USING (gauge_id)
JOIN v_colors col ON col.color_id = c.color_id
LEFT JOIN suppliers s ON s.supplier_id = c.supplier_id;

-- Coil ordered from a supplier and not here yet.
CREATE TABLE coil_incoming (
    incoming_id   serial PRIMARY KEY,
    color_id      int          NOT NULL REFERENCES colors,
    gauge_id      smallint     NOT NULL REFERENCES gauges,
    width_in      numeric(6,3) NOT NULL CHECK (width_in > 0),
    substrate     text,
    lf            numeric(10,1) NOT NULL CHECK (lf > 0),
    expected_on   date,
    supplier_po   text,
    note          text,
    status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'received', 'cancelled')),
    coil_id       int REFERENCES coils,            -- the coil it became
    created_by    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    closed_by     text,
    closed_at     timestamptz
);
CREATE INDEX coil_incoming_open_idx ON coil_incoming (color_id, gauge_id) WHERE status = 'open';

-- Extra footage reserved on top of what the pieces take, by kind of item.
CREATE TABLE coil_waste_allowances (
    category    text PRIMARY KEY,
    pct         numeric(5,2) NOT NULL CHECK (pct >= 0 AND pct <= 50),
    updated_by  text,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO coil_waste_allowances (category, pct) VALUES
    ('panel', 2), ('trim', 5), ('custom_trim', 5), ('downspout', 2), ('flat_sheet', 0);

CREATE TABLE coil_reservations (
    reservation_id  bigserial PRIMARY KEY,
    order_id        int    NOT NULL REFERENCES orders ON DELETE CASCADE,
    order_item_id   bigint REFERENCES order_items ON DELETE SET NULL,
    coil_id         int    REFERENCES coils,
    incoming_id     int    REFERENCES coil_incoming,
    lf              numeric(10,1) NOT NULL CHECK (lf > 0),
    consumed_lf     numeric(10,1) NOT NULL DEFAULT 0,
    status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'consumed', 'released')),
    source          text NOT NULL CHECK (source IN ('auto', 'manual')),
    spec_key        text,          -- what the line needed when reserved (color|gauge|width|substrate)
    reason          text,
    created_by      text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    released_by     text,
    released_at     timestamptz,
    release_reason  text,
    CHECK ((coil_id IS NULL) <> (incoming_id IS NULL)),
    CHECK (consumed_lf >= 0 AND consumed_lf <= lf)
);
CREATE INDEX coil_res_coil_idx ON coil_reservations (coil_id) WHERE status = 'active';
CREATE INDEX coil_res_incoming_idx ON coil_reservations (incoming_id) WHERE status = 'active';
CREATE INDEX coil_res_item_idx ON coil_reservations (order_item_id);
CREATE INDEX coil_res_order_idx ON coil_reservations (order_id);

-- Which run used up which reservation, so an undo can put it back.
CREATE TABLE coil_reservation_consumptions (
    production_run_id bigint NOT NULL REFERENCES production_runs ON DELETE CASCADE,
    reservation_id    bigint NOT NULL REFERENCES coil_reservations ON DELETE CASCADE,
    lf                numeric(10,1) NOT NULL CHECK (lf > 0),
    PRIMARY KEY (production_run_id, reservation_id)
);

-- Every reservation change, with who and why. A plain log (no foreign keys), so it
-- outlives a deleted order and can be written while one is being deleted.
CREATE TABLE coil_reservation_events (
    event_id        bigserial PRIMARY KEY,
    reservation_id  bigint,
    order_id        int,
    order_item_id   bigint,
    coil_id         int,
    incoming_id     int,
    action          text NOT NULL,   -- reserve, manual_reserve, release, consume, unconsume, move, hold_off, resume, receive
    lf              numeric(10,1),
    reason          text,
    performed_by    text,
    occurred_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coil_res_events_order_idx ON coil_reservation_events (order_id, occurred_at);

-- Each cut line's coil: what it needs, what's reserved, and what's short.
CREATE TABLE coil_line_needs (
    order_item_id    bigint PRIMARY KEY REFERENCES order_items ON DELETE CASCADE,
    order_id         int NOT NULL REFERENCES orders ON DELETE CASCADE,
    color_id         int,
    gauge_id         smallint,
    width_in         numeric(6,3),
    substrate        text,
    base_lf          numeric(10,1),
    waste_pct        numeric(5,2),
    need_lf          numeric(10,1),
    cut_lf           numeric(10,1) NOT NULL DEFAULT 0,
    reserved_lf      numeric(10,1) NOT NULL DEFAULT 0,   -- on coils here
    incoming_lf      numeric(10,1) NOT NULL DEFAULT 0,   -- on coil on the way
    short_lf         numeric(10,1) NOT NULL DEFAULT 0,
    status           text NOT NULL CHECK (status IN ('covered', 'incoming', 'short', 'not_tracked', 'done', 'hold_off')),
    hold_off         boolean NOT NULL DEFAULT false,
    hold_off_reason  text,
    hold_off_by      text,
    hold_off_at      timestamptz,
    updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX coil_line_needs_order_idx ON coil_line_needs (order_id);
CREATE INDEX coil_line_needs_short_idx ON coil_line_needs (color_id, gauge_id) WHERE status = 'short';

ALTER TABLE orders ADD COLUMN material_status text
    CHECK (material_status IN ('covered', 'incoming', 'short'));

-- Never promise more footage than a coil (or a coil on the way) has. Locking the coil row
-- makes two orders reserving at once take turns.
CREATE FUNCTION fn_coil_reservation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    have    numeric;
    others  numeric;
    what    text;
    st      text;
BEGIN
    -- All of it cut: used up. Some put back by an undo: active again.
    IF NEW.status = 'active' AND NEW.consumed_lf >= NEW.lf THEN
        NEW.status := 'consumed';
    ELSIF NEW.status = 'consumed' AND NEW.consumed_lf < NEW.lf THEN
        NEW.status := 'active';
    END IF;
    IF NEW.status <> 'active' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'active'
       AND NEW.coil_id IS NOT DISTINCT FROM OLD.coil_id
       AND NEW.incoming_id IS NOT DISTINCT FROM OLD.incoming_id
       AND NEW.lf - NEW.consumed_lf <= OLD.lf - OLD.consumed_lf THEN
        RETURN NEW;   -- holds the same or less: nothing to check
    END IF;
    IF NEW.coil_id IS NOT NULL THEN
        SELECT current_lf, status::text, coil_tag INTO have, st, what FROM coils WHERE coil_id = NEW.coil_id FOR UPDATE;
        IF st NOT IN ('received', 'in_stock', 'on_machine') THEN
            RAISE EXCEPTION 'Coil % isn''t on hand, so it can''t be reserved.', what;
        END IF;
        SELECT COALESCE(sum(lf - consumed_lf), 0) INTO others FROM coil_reservations
         WHERE coil_id = NEW.coil_id AND status = 'active' AND reservation_id <> COALESCE(NEW.reservation_id, -1);
        what := 'Coil ' || what;
    ELSE
        SELECT lf, status INTO have, st FROM coil_incoming WHERE incoming_id = NEW.incoming_id FOR UPDATE;
        IF st <> 'open' THEN
            RAISE EXCEPTION 'That coil on the way was already received or cancelled.';
        END IF;
        SELECT COALESCE(sum(lf - consumed_lf), 0) INTO others FROM coil_reservations
         WHERE incoming_id = NEW.incoming_id AND status = 'active' AND reservation_id <> COALESCE(NEW.reservation_id, -1);
        what := 'The coil on the way';
    END IF;
    IF others + (NEW.lf - NEW.consumed_lf) > have + 0.05 THEN
        RAISE EXCEPTION '% has only % LF free (% LF is already reserved).',
            what, trim_scale(round(greatest(have - others, 0), 1)), trim_scale(round(others, 1));
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER coil_reservation_guard BEFORE INSERT OR UPDATE ON coil_reservations
    FOR EACH ROW EXECUTE FUNCTION fn_coil_reservation_guard();

-- A run for an order line uses up that line's reservations: the coil it was cut from
-- first, then its other coils, then coil on the way. Runs before production_run_post
-- (triggers fire in name order), which takes the footage off the coil.
CREATE FUNCTION fn_production_run_consume() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    left_lf numeric := NEW.lf_used;
    r       record;
    take    numeric;
BEGIN
    IF NEW.order_item_id IS NULL THEN RETURN NEW; END IF;
    FOR r IN SELECT * FROM coil_reservations
              WHERE order_item_id = NEW.order_item_id AND status = 'active'
              ORDER BY (coil_id = NEW.coil_id) DESC NULLS LAST, (coil_id IS NULL), reservation_id
              FOR UPDATE LOOP
        EXIT WHEN left_lf <= 0;
        take := least(left_lf, r.lf - r.consumed_lf);
        CONTINUE WHEN take <= 0;
        UPDATE coil_reservations SET consumed_lf = consumed_lf + take WHERE reservation_id = r.reservation_id;
        INSERT INTO coil_reservation_consumptions (production_run_id, reservation_id, lf)
        VALUES (NEW.production_run_id, r.reservation_id, take);
        INSERT INTO coil_reservation_events (reservation_id, order_id, order_item_id, coil_id, incoming_id, action, lf, reason, performed_by)
        VALUES (r.reservation_id, r.order_id, r.order_item_id, r.coil_id, r.incoming_id, 'consume', take,
                'Cut from coil ' || (SELECT coil_tag FROM coils WHERE coil_id = NEW.coil_id), NEW.operator);
        left_lf := left_lf - take;
    END LOOP;
    RETURN NEW;
END $$;
CREATE TRIGGER production_run_consume AFTER INSERT ON production_runs
    FOR EACH ROW EXECUTE FUNCTION fn_production_run_consume();

-- Undoing a run puts its reservations back, as far as the coil still has room for them
-- (the footage is already back on the coil when the run row is deleted).
CREATE FUNCTION fn_production_run_unconsume() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    c       record;
    r       record;
    have    numeric;
    others  numeric;
    room    numeric;
    back_lf numeric;
BEGIN
    FOR c IN SELECT * FROM coil_reservation_consumptions WHERE production_run_id = OLD.production_run_id LOOP
        SELECT * INTO r FROM coil_reservations WHERE reservation_id = c.reservation_id FOR UPDATE;
        back_lf := c.lf;
        IF r.status = 'released' THEN CONTINUE; END IF;
        IF r.coil_id IS NOT NULL THEN
            SELECT CASE WHEN status IN ('received', 'in_stock', 'on_machine') THEN current_lf ELSE 0 END
              INTO have FROM coils WHERE coil_id = r.coil_id FOR UPDATE;
            SELECT COALESCE(sum(lf - consumed_lf), 0) INTO others FROM coil_reservations
             WHERE coil_id = r.coil_id AND status = 'active' AND reservation_id <> r.reservation_id;
        ELSE
            SELECT CASE WHEN status = 'open' THEN lf ELSE 0 END INTO have FROM coil_incoming WHERE incoming_id = r.incoming_id FOR UPDATE;
            SELECT COALESCE(sum(lf - consumed_lf), 0) INTO others FROM coil_reservations
             WHERE incoming_id = r.incoming_id AND status = 'active' AND reservation_id <> r.reservation_id;
        END IF;
        room := greatest(have - others - (r.lf - r.consumed_lf), 0);
        IF back_lf <= room THEN
            UPDATE coil_reservations SET consumed_lf = consumed_lf - back_lf WHERE reservation_id = r.reservation_id;
        ELSE
            -- Only part fits back: the reservation shrinks by the rest.
            IF r.consumed_lf - back_lf + (r.lf - r.consumed_lf) + room <= 0 THEN
                UPDATE coil_reservations SET status = 'released', released_at = now(), released_by = 'CRM',
                       release_reason = 'Run undone; the coil had no room left for it', consumed_lf = 0
                 WHERE reservation_id = r.reservation_id;
            ELSE
                UPDATE coil_reservations SET lf = lf - back_lf + room, consumed_lf = consumed_lf - back_lf
                 WHERE reservation_id = r.reservation_id;
            END IF;
        END IF;
        INSERT INTO coil_reservation_events (reservation_id, order_id, order_item_id, coil_id, incoming_id, action, lf, reason)
        VALUES (r.reservation_id, r.order_id, r.order_item_id, r.coil_id, r.incoming_id, 'unconsume', least(back_lf, room),
                'Run undone');
    END LOOP;
    RETURN OLD;
END $$;
CREATE TRIGGER production_run_unconsume BEFORE DELETE ON production_runs
    FOR EACH ROW EXECUTE FUNCTION fn_production_run_unconsume();

-- A line taken off an order lets go of its coil.
CREATE FUNCTION fn_order_item_release_coil() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO coil_reservation_events (reservation_id, order_id, order_item_id, coil_id, incoming_id, action, lf, reason)
    SELECT reservation_id, order_id, order_item_id, coil_id, incoming_id, 'release', lf - consumed_lf, 'Line removed from the order'
      FROM coil_reservations WHERE order_item_id = OLD.order_item_id AND status = 'active';
    UPDATE coil_reservations
       SET status = CASE WHEN consumed_lf > 0 THEN 'consumed' ELSE 'released' END,
           lf = CASE WHEN consumed_lf > 0 THEN consumed_lf ELSE lf END,
           released_at = now(), released_by = 'CRM', release_reason = 'Line removed from the order'
     WHERE order_item_id = OLD.order_item_id AND status = 'active';
    RETURN OLD;
END $$;
CREATE TRIGGER order_item_release_coil BEFORE DELETE ON order_items
    FOR EACH ROW EXECUTE FUNCTION fn_order_item_release_coil();

-- On hand, reserved and available, for each coil on hand and each coil on the way.
CREATE VIEW v_coil_availability AS
SELECT c.coil_id, c.current_lf AS on_hand_lf,
       COALESCE(r.reserved, 0) AS reserved_lf,
       c.current_lf - COALESCE(r.reserved, 0) AS available_lf
FROM coils c
LEFT JOIN (SELECT coil_id, sum(lf - consumed_lf) AS reserved FROM coil_reservations
            WHERE status = 'active' AND coil_id IS NOT NULL GROUP BY coil_id) r USING (coil_id)
WHERE c.status IN ('received', 'in_stock', 'on_machine');

CREATE VIEW v_incoming_availability AS
SELECT i.incoming_id, i.lf AS incoming_lf,
       COALESCE(r.reserved, 0) AS reserved_lf,
       i.lf - COALESCE(r.reserved, 0) AS available_lf
FROM coil_incoming i
LEFT JOIN (SELECT incoming_id, sum(lf - consumed_lf) AS reserved FROM coil_reservations
            WHERE status = 'active' AND incoming_id IS NOT NULL GROUP BY incoming_id) r USING (incoming_id)
WHERE i.status = 'open';
