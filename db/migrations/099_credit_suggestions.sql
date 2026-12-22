-- Suggested credit limits (Tyler 2026-12-22). QuickBooks has years of invoices and payments;
-- the CRM keeps a copy of the parts that matter (amounts, dates, when each was paid) to work
-- out how much each customer buys, how fast they pay and how much they usually owe.

-- Each QuickBooks invoice, credit memo and refund, by customer (a QuickBooks job counts as its parent).
CREATE TABLE ar_docs (
    kind          text NOT NULL CHECK (kind IN ('invoice', 'credit_memo', 'refund')),
    qbo_id        text NOT NULL,
    customer_id   int REFERENCES customers(customer_id) ON DELETE CASCADE,
    qbo_customer  text,
    doc_number    text,
    txn_date      date NOT NULL,
    due_date      date,
    total         numeric(12,2) NOT NULL,
    balance       numeric(12,2),
    paid_on       date,           -- the last payment that brought the balance to nothing
    voided        boolean NOT NULL DEFAULT false,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, qbo_id)
);
CREATE INDEX ar_docs_customer ON ar_docs (customer_id, txn_date);

-- Each payment's share of each invoice (to know when an invoice was paid).
CREATE TABLE ar_payments (
    payment_id    text NOT NULL,
    qbo_invoice   text NOT NULL,
    paid_on       date NOT NULL,
    amount        numeric(12,2) NOT NULL,
    PRIMARY KEY (payment_id, qbo_invoice)
);
CREATE INDEX ar_payments_invoice ON ar_payments (qbo_invoice);

-- Paperwork the numbers can't show.
ALTER TABLE customers
    ADD COLUMN credit_application_on date,
    ADD COLUMN personal_guarantee    boolean NOT NULL DEFAULT false,
    ADD COLUMN trade_references      text,
    ADD COLUMN credit_report_note    text;

-- A lien notice sent for a big job.
ALTER TABLE orders ADD COLUMN lien_notice_on date, ADD COLUMN lien_notice_by text;

ALTER TABLE qbo_connection ADD COLUMN ar_checked_at timestamptz;

INSERT INTO app_settings (key, value) VALUES
  ('credit_starter_limit', '2500'),    -- new customers (under 3 months of history)
  ('credit_max_limit', '50000'),       -- no suggestion above this
  ('credit_no_application_cap', '10000'), -- without a credit application on file
  ('lien_notice_over', '10000')        -- remind to send a lien notice on job orders over this
ON CONFLICT (key) DO NOTHING;
