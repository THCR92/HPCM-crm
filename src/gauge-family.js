// Items that differ only by gauge ("Tuff Rib Panel 26 GA", "Tuff Rib Panel 29 GA") are shown as
// one item with its gauges (Tyler 2026-12-02). Each gauge stays its own product with its own
// price and QuickBooks item. The quote form groups the same way (public/order-form.js familyOf).
const GA_RE = /\s*\b(\d{2})\s*GA\b\.?/i;
const METAL = ['panel', 'trim', 'custom_trim', 'downspout', 'flat_sheet'];

const familyName = (p) => (METAL.includes(p.category) ? p.name.replace(GA_RE, ' ').replace(/\s{2,}/g, ' ').trim() : p.name);
const gaugeOf = (p) => {
  if (!METAL.includes(p.category)) return null;
  const m = GA_RE.exec(p.name);
  return Number(p.gauge) || (m ? Number(m[1]) : ['trim', 'custom_trim'].includes(p.category) ? 26 : null);
};
const familyKey = (p) => (METAL.includes(p.category) ? `${p.category}|${familyName(p).toLowerCase()}` : `id|${p.product_id}`);

// Rows grouped by family (in the order the first of each family comes), each family by gauge.
function byFamily(rows) {
  const fams = new Map();
  for (const r of rows) {
    const k = familyKey(r);
    if (!fams.has(k)) fams.set(k, []);
    fams.get(k).push(r);
  }
  const out = [];
  for (const fam of fams.values()) {
    if (fam.length > 1) {
      fam.sort((a, b) => (gaugeOf(b) || 0) - (gaugeOf(a) || 0));
      fam.forEach((r, i) => Object.assign(r, { famName: familyName(r), famGauge: gaugeOf(r) || '?', famHead: i === 0, famSize: fam.length }));
    }
    out.push(...fam);
  }
  return out;
}

module.exports = { GA_RE, METAL, familyName, gaugeOf, familyKey, byFamily };
