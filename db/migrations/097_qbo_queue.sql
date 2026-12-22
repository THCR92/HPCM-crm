-- QuickBooks invoice queue (Tyler 2026-12-22). Every invoice job (send the invoice, the
-- deposit invoice, a new number, a void) is a row here, written in the same transaction as
-- the change that needs it (an order marked Ready), so a restart or a QuickBooks outage
-- never loses it. One worker at a time per order; each job has a stable id that is also
-- QuickBooks' requestid for the create, so a create whose answer was lost isn't made twice.

CREATE TABLE qbo_jobs (
    job_id        bigserial PRIMARY KEY,
    op_id         uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    order_id      int NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
    kind          text NOT NULL CHECK (kind IN ('invoice', 'deposit', 'renumber', 'void')),
    payload       jsonb,
    reason        text,
    status        text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled', 'skipped')),
    waiting       text,            -- why a pending job is waiting (QuickBooks not connected)
    attempts      int NOT NULL DEFAULT 0,
    max_attempts  int NOT NULL DEFAULT 8,
    run_after     timestamptz NOT NULL DEFAULT now(),
    locked_by     text,
    locked_at     timestamptz,
    last_error    text,
    result        text,
    created_by    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz
);
-- Asking again while a job waits reuses it (one waiting job per order and kind).
CREATE UNIQUE INDEX qbo_jobs_one_pending ON qbo_jobs (order_id, kind) WHERE status = 'pending';
-- Per-order lock: two workers can never send the same order at the same time.
CREATE UNIQUE INDEX qbo_jobs_one_running ON qbo_jobs (order_id) WHERE status = 'running';
CREATE INDEX qbo_jobs_due ON qbo_jobs (run_after) WHERE status = 'pending';
CREATE INDEX qbo_jobs_order ON qbo_jobs (order_id, job_id DESC);

-- What the last check found when it compared each invoice with QuickBooks.
CREATE TABLE qbo_invoice_checks (
    order_id      int PRIMARY KEY REFERENCES orders(order_id) ON DELETE CASCADE,
    checked_at    timestamptz NOT NULL DEFAULT now(),
    qbo_doc       text,
    qbo_total     numeric(12,2),
    qbo_balance   numeric(12,2),
    crm_total     numeric(12,2),
    problem       text
);

-- Orders that reach Ready from now on are sent automatically if they're ever missed. Older
-- ones without an invoice are only listed on the check page (some predate QuickBooks).
INSERT INTO app_settings (key, value) VALUES ('qbo_queue_since', now()::text) ON CONFLICT (key) DO NOTHING;
