// The purchase order as a PDF, HPCM-branded like the quote PDF (Tyler 2026-12-23): supplier, ship to,
// dates and terms, lines with the supplier's codes, charges and total. Internal notes never print.
const path = require('path');
const PDFDocument = require('pdfkit');
const { UOM_LABEL, CHARGE_LABEL } = require('./purchasing');

const NAVY = '#1d315e';
const MUTED = '#5b6573';
const LINE = '#d9dde2';
const LOGO = path.join(__dirname, '..', 'public', 'logo.png');
const SHOP = '805 E Fox Farm Rd Unit B · Cheyenne, WY 82007 · (307) 331-6449';
const money = (n, d = 2) => (n === null || n === undefined ? '' : Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: d, maximumFractionDigits: d }));
const num = (n, d = 3) => (n === null || n === undefined ? '' : Number(n).toLocaleString('en-US', { maximumFractionDigits: d }));
const usDate = (d) => {
  if (!d) return '';
  const s = typeof d === 'string' ? d.slice(0, 10) : new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
  const [y, m, day] = s.split('-');
  return `${Number(m)}/${Number(day)}/${y}`;
};

function poPdf({ po, supplier, lines, charges, cost }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 36, bottom: 40, left: 40, right: 40 }, info: { Title: po.po_number } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;

    doc.image(LOGO, left, 36, { width: 130 });
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(SHOP, left, 108);
    doc.font('Helvetica-Bold').fontSize(20).fillColor(NAVY).text(`PURCHASE ORDER ${po.po_number}`, left, 40, { width, align: 'right' });
    doc.font('Helvetica').fontSize(10).fillColor('black').text(usDate(po.approved_at || po.created_at), { width, align: 'right' });
    doc.moveTo(left, 124).lineTo(left + width, 124).lineWidth(1.5).strokeColor(NAVY).stroke();

    const half = width / 2;
    let y = 134;
    const block = (x, title, body) => {
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(MUTED).text(title.toUpperCase(), x, y, { width: half - 12 });
      doc.font('Helvetica').fontSize(10).fillColor('black').text(body || '', x, y + 12, { width: half - 12 });
      return doc.y;
    };
    const supplierText = [supplier.name, supplier.billing_address, supplier.contact_name, supplier.order_email || supplier.email, supplier.phone]
      .filter(Boolean).join('\n');
    const y1 = block(left, 'Supplier', supplierText);
    const y2 = block(left + half, 'Ship to', po.ship_to);
    y = Math.max(y1, y2) + 10;
    const fields = [
      ['Account #', supplier.account_number], ['Their ref', po.supplier_ref],
      ['Ship by', usDate(po.expected_ship_on)], ['Needed by', usDate(po.expected_on)],
      ['Freight', po.freight_terms], ['Terms', po.payment_terms],
    ].filter(([, v]) => v);
    fields.forEach(([k, v], i) => {
      const x = left + (i % 2) * half;
      if (i % 2 === 0 && i) y += 15;
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(k, x, y, { width: 70 });
      doc.font('Helvetica').fontSize(10).fillColor('black').text(v, x + 72, y - 1, { width: half - 80, height: 13, ellipsis: true });
    });
    y += 24;

    const cols = [
      { key: 'no', label: '#', w: 22 }, { key: 'code', label: 'Your code', w: 70 }, { key: 'desc', label: 'Description', w: 220 },
      { key: 'qty', label: 'Qty', w: 60, align: 'right' }, { key: 'unit', label: 'Unit price', w: 66, align: 'right' }, { key: 'ext', label: 'Amount', w: 70, align: 'right' },
    ];
    const scale = width / cols.reduce((a, c) => a + c.w, 0);
    cols.forEach((c) => { c.w *= scale; });
    const row = (vals, { bold = false, color = 'black' } = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(color);
      const h = Math.max(...cols.map((c) => doc.heightOfString(String(vals[c.key] ?? ''), { width: c.w - 6 }))) + 6;
      if (y + h > doc.page.height - doc.page.margins.bottom - 20) { doc.addPage(); y = doc.page.margins.top; }
      let x = left;
      for (const c of cols) { doc.text(String(vals[c.key] ?? ''), x + 3, y + 3, { width: c.w - 6, align: c.align || 'left' }); x += c.w; }
      y += h;
      doc.moveTo(left, y).lineTo(left + width, y).lineWidth(0.5).strokeColor(LINE).stroke();
    };
    row(Object.fromEntries(cols.map((c) => [c.key, c.label])), { bold: true, color: NAVY });
    for (const l of lines) {
      const est = [l.est_lf ? `about ${num(l.est_lf, 0)} LF` : null, l.est_weight_lb ? `about ${num(l.est_weight_lb, 0)} lb` : null].filter(Boolean).join(', ');
      row({
        no: l.line_no, code: l.supplier_code || '',
        desc: `${l.description}${est ? `\n${est}` : ''}${l.expected_on ? `\nNeeded by ${usDate(l.expected_on)}` : ''}${l.note ? `\n${l.note}` : ''}`,
        qty: `${num(l.qty)} ${UOM_LABEL[l.uom]}`, unit: money(l.unit_cost, Number(l.unit_cost) % 0.01 ? 4 : 2), ext: money(Number(l.qty) * Number(l.unit_cost)),
      });
    }
    y += 6;
    const total = (label, amount, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9.5).fillColor('black');
      doc.text(label, left, y, { width: width - 90, align: 'right' });
      doc.text(money(amount), left + width - 86, y, { width: 86, align: 'right' });
      y += bold ? 17 : 14;
    };
    total('Material', cost.material);
    for (const c of charges) total(`${CHARGE_LABEL[c.kind]}${c.description ? `: ${c.description}` : ''}`, c.amount);
    total('Total', cost.total, true);
    if (po.notes) {
      y += 8;
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor(MUTED).text('NOTES', left, y);
      doc.font('Helvetica').fontSize(9.5).fillColor('black').text(po.notes, left, y + 12, { width });
      y = doc.y;
    }
    y += 14;
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(
      `Please confirm this order, its prices and the ship date by replying to this email or calling (307) 331-6449. Put ${po.po_number} on your acknowledgment, packing slip and invoice.`,
      left, y, { width });
    doc.end();
  });
}

module.exports = { poPdf };
