// Customer types and the price premium each pays (Tyler 2026-11-11): a percent added to
// price list prices on quotes and orders, e.g. homeowners +15%, supply houses -10%.
const { query } = require('./db');

const TYPE_LABEL = {
  contractor: 'Contractor / Builder', vip_contractor: 'VIP Contractor', homeowner: 'Homeowner', supply_house: 'Supply house',
  commercial: 'Commercial', dealer: 'Dealer', other: 'Other',
};
const TYPES = Object.keys(TYPE_LABEL);

// { contractor: 0, homeowner: 15, ... } with 0 for types not set.
async function premiums(db = { query }) {
  const { rows } = await db.query('SELECT customer_type::text AS t, premium_pct FROM customer_type_premiums');
  const out = Object.fromEntries(TYPES.map((t) => [t, 0]));
  for (const r of rows) out[r.t] = Number(r.premium_pct) || 0;
  return out;
}

async function premiumFor(customerId, db = { query }) {
  if (!customerId) return 0;
  // The customer's own adjustment, when set, replaces their type's (Tyler 2026-11-12).
  const { rows: [r] } = await db.query(`SELECT COALESCE(c.premium_pct, p.premium_pct, 0) AS pct FROM customers c
    LEFT JOIN customer_type_premiums p USING (customer_type) WHERE c.customer_id = $1`, [customerId]);
  return r ? Number(r.pct) || 0 : 0;
}

// Pricing agreements (Tyler 2026-12-22): a percent for one customer on one item or a whole
// category, in place of their premium. The item's own agreement wins over its category's.
const AGREEMENT_ACTIVE = "a.ended_at IS NULL AND a.starts_on <= (now() AT TIME ZONE 'America/Denver')::date AND (a.ends_on IS NULL OR a.ends_on >= (now() AT TIME ZONE 'America/Denver')::date)";
async function pricingFor(customerId, db = { query }) {
  if (!customerId) return { base: 0, agreements: [] };
  const { rows } = await db.query(`SELECT a.product_id, a.category, a.adjust_pct AS pct FROM pricing_agreements a
    WHERE a.customer_id = $1 AND ${AGREEMENT_ACTIVE}`, [customerId]);
  return { base: await premiumFor(customerId, db), agreements: rows };
}
function pctFor(pricing, product) {
  if (!pricing) return 0;
  const id = Number(product.id ?? product.product_id);
  const own = pricing.agreements.find((a) => a.product_id && Number(a.product_id) === id);
  if (own) return Number(own.pct) || 0;
  const cat = pricing.agreements.find((a) => a.category && a.category === product.category);
  if (cat) return Number(cat.pct) || 0;
  return pricing.base;
}

// A list price with the customer's premium, to the cent.
const withPremium = (price, pct) => (price === '' || price === null || price === undefined ? price
  : Math.round(Number(price) * (1 + (Number(pct) || 0) / 100) * 100) / 100);

module.exports = { TYPE_LABEL, TYPES, premiums, premiumFor, withPremium, pricingFor, pctFor, AGREEMENT_ACTIVE };
