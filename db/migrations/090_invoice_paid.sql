-- Tyler, 2026-12-07: completed orders all read "Invoiced", even when the QuickBooks invoice
-- is paid. The CRM now reads each open invoice's balance from QuickBooks (every 10 minutes,
-- and when the order page opens) and shows Paid once nothing is owed.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS invoice_balance numeric(12,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS invoice_paid_at timestamptz;
