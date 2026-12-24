// Deposits paid on an order and what's left to pay: the one calculation for the deposit check
// before work starts and every printed balance (finding 9). Takes an order row with
// deposit_amount (entered by the office), and the deposit invoice fields from QuickBooks:
// qbo_deposit_invoice_id, deposit_invoice_amount, deposit_balance, deposit_paid_at, deposit_doc_number.
const r2 = (n) => Math.round(Number(n) * 100) / 100;

function depositsPaid(o) {
  const received = Number(o.deposit_amount || 0);
  let invoicePaid = 0;
  if (o.qbo_deposit_invoice_id) {
    const amount = Number(o.deposit_invoice_amount || 0);
    invoicePaid = o.deposit_paid_at ? amount : Math.max(0, amount - Number(o.deposit_balance ?? amount));
  }
  return { received: r2(received), invoice_paid: r2(invoicePaid), total: r2(received + invoicePaid) };
}

// Rows for a printed total: [label, amount (negative = taken off)], ending with Balance due.
// Empty when nothing has been paid.
function balanceRows(o) {
  const p = depositsPaid(o);
  if (!p.total) return [];
  const rows = [];
  if (p.received) rows.push(['Deposit received', -p.received]);
  if (p.invoice_paid) rows.push([`Deposit paid (invoice ${o.deposit_doc_number || 'deposit'})`, -p.invoice_paid]);
  rows.push(['Balance due', r2(Number(o.grand_total) - p.total)]);
  return rows;
}

module.exports = { depositsPaid, balanceRows };
