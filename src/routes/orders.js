// Orders: one order = one cut sheet. Sections (Roof / Wall / Trim / Other)
// hold the cut-sheet rows; billable sq ft / LF are computed by the database.
const express = require('express');
const { fulfillLabel, atJob, FULFILLMENTS } = require('../fulfillment');
const Delivery = require('../delivery');
const { query, tx } = require('../db');
const { feetInches } = require('../length');
const { RUNNABLE, footage, runError } = require('../production');
const { syncOrderSupplies } = require('../supplies');
const MaterialOrders = require('../material-orders');
const Reservations = require('../reservations');
const WorkOrders = require('../work-orders');
const Controls = require('../controls');
const OrderStatus = require('../order-status');
const TrimPrice = require('../../public/trim-price');
const CoilNeed = require('../../public/coil-need');
const qbo = require('../qbo');
const mail = require('../mail');
const { quotePdf, drawingFiles } = require('../quote-pdf');
const CustomerTypes = require('../customer-types');
const notices = require('../notices');
const proof = require('../proof');
const { can, need, userName, isAdmin, currentUser } = require('../auth');
const Screws = require('../../public/screws');
const {
  html, raw, layout, money, num, date, statusBadge, UNIT_LABEL, STATUS_LABEL, AREA_LABEL, LOST_REASONS, deleteButton, typedDelete,
} = require('../html');
// Day of the week for a date, e.g. "Fri" (for the need-by date on the cut sheet).
const weekday = (d) => {
  const [y, m, day] = (typeof d === 'string' ? d : d.toISOString()).slice(0, 10).split('-').map(Number);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(y, m - 1, day)).getUTCDay()];
};

const router = require('../async-router')();

const EDITABLE = ['quote', 'confirmed', 'in_production', 'ready'];
// Completed orders can be corrected (wrong measurements or quantities, Tyler 2026-11-30).
const CORRECTABLE = ['completed', 'invoiced'];
// Statuses a person can pick. "invoiced" is set when the order goes to QuickBooks.
const SETTABLE = ['quote', 'confirmed', 'in_production', 'ready', 'completed', 'cancelled'];
const APPROVED = ['confirmed', 'in_production', 'ready', 'completed'];
// Work starting or going out: credit hold and the deposit are checked (Tyler 2026-12-22).
const PRODUCE = ['in_production', 'ready', 'completed'];
const AREAS = ['roof', 'wall', 'trim', 'other'];

const Waiting = require('../waiting');
const Revisions = require('../revisions');
const ChangeOrders = require('../change-orders');
// A date (or timestamp) as YYYY-MM-DD in Cheyenne, and today's.
const dateStr = (d) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Denver' }));
// When the customer sent it: the day they placed the order, or wrote the quote.
const sentOn = (o) => (o.placed_in_portal && o.ordered_on ? o.ordered_on : o.created_at);
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
// Expired quotes leave Open and Quotes for their own tab (Tyler 2026-11-12).
const TABS = {
  open: { label: 'Open', where: `o.status IN ('quote','confirmed','in_production','ready') AND NOT ${Waiting.EXPIRED}` },
  waiting: { label: 'Waiting on you', where: Waiting.WAITING },
  quote: { label: 'Quotes', where: `o.status = 'quote' AND NOT ${Waiting.EXPIRED}` },
  approved: { label: 'Customer accepted', where: `o.status = 'quote' AND o.customer_decision = 'approved' AND NOT ${Waiting.EXPIRED}` },
  expired: { label: 'Expired quotes', where: Waiting.EXPIRED },
  shop: { label: 'In the shop', where: "o.status IN ('confirmed','in_production','ready')" },
  // Most recently completed first (Tyler 2026-11-30).
  completed: { label: 'Completed', where: "o.status IN ('completed','invoiced')", order: 'o.completed_at DESC NULLS LAST, o.order_id DESC' },
  all: { label: 'All', where: 'true' },
};

// Safe to drop into a <script> tag.
const jsonForScript = (v) => raw(JSON.stringify(v).replace(/</g, '\\u003c'));

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function loadOrder(id) {
  const { rows: [order] } = await query(`
    SELECT o.*, c.display_name AS customer_name, c.phone AS customer_phone, c.email AS customer_email,
           c.portal_enabled AS customer_portal,
           t.lines_subtotal, t.taxable_subtotal, t.pre_tax_total,
           t.tax_exempt AS tax_exempt_effective, t.tax_amount, t.grand_total,
           (o.created_at AT TIME ZONE 'America/Denver')::date AS quoted_on,
           COALESCE(o.quote_expires_on, (o.created_at AT TIME ZONE 'America/Denver')::date + 30) AS valid_until
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id)
    WHERE o.order_id = $1`, [id]);
  if (!order) return null;
  const { rows: sections } = await query(
    'SELECT * FROM order_sections WHERE order_id = $1 ORDER BY sort_order, section_id', [id]);
  const { rows: items } = await query(`
    SELECT oi.*, p.name AS product_name, p.sku, p.category, p.is_rental, p.needs_pitch, p.needs_dims, p.needs_drawing,
           EXISTS (SELECT 1 FROM order_attachments a WHERE a.order_item_id = oi.order_item_id AND NOT a.is_proof AND NOT a.pending AND a.retired_at IS NULL) AS has_drawing, p.gauge_id AS product_gauge_id, p.girth_in AS product_girth_in,
           p.flat_extra_in AS product_flat_extra,
           (SELECT pp.coil_extra_in FROM panel_profiles pp WHERE pp.profile_id = p.profile_id) AS coil_extra,
           COALESCE(p.coil_width_in, (SELECT pp.coil_width_in FROM panel_profiles pp WHERE pp.profile_id = p.profile_id)) AS coil_width,
           p.standard_length_in AS product_std_length,
           (SELECT pp.coverage_width_in FROM panel_profiles pp WHERE pp.profile_id = p.profile_id) AS coverage,
           -- Coil needed lists the color with its supplier: that's the coil to pull (Tyler 2026-12-22).
           col.name || CASE WHEN col.finish <> 'smooth' THEN ' (' || col.finish_label || ')' ELSE '' END
             || COALESCE(', ' || col.supplier_name, '') AS coil_color,
           (SELECT pp.seam_type FROM panel_profiles pp WHERE pp.profile_id = p.profile_id) AS seam_type,
           (SELECT pp.has_rib FROM panel_profiles pp WHERE pp.profile_id = p.profile_id) AS has_rib,
           g.gauge,
           -- The color without its coil supplier, on the cut sheet too (Tyler 2026-11-05).
           col.name || CASE WHEN col.finish <> 'smooth' THEN ' (' || col.finish_label || ')' ELSE '' END AS color_name,
           col.name || CASE WHEN col.finish <> 'smooth' THEN ' (' || col.finish_label || ')' ELSE '' END AS customer_color,
           fn_format_length(oi.length_in) AS length_display, ts.girth_in
    FROM order_items oi
    JOIN products p USING (product_id)
    LEFT JOIN gauges g ON g.gauge_id = p.gauge_id
    LEFT JOIN v_colors col ON col.color_id = oi.color_id
    LEFT JOIN order_item_trim_specs ts USING (order_item_id)
    WHERE oi.order_id = $1 ORDER BY oi.line_no`, [id]);
  for (const s of sections) s.items = items.filter((i) => i.section_id === s.section_id);
  const loose = items.filter((i) => !sections.some((s) => s.section_id === i.section_id));
  if (loose.length) sections.push({ section_id: null, area: 'other', label: null, items: loose });
  order.sections = sections;
  const { rows: attachments } = await query(`
    SELECT a.attachment_id, a.order_item_id, a.filename, a.content_type, a.byte_size, a.note, a.created_at, a.uploaded_by, a.from_customer, a.is_proof,
           a.pending, a.change_order_id, a.retire_change_order_id, a.sha256, oi.line_no, p.name AS product_name
    FROM order_attachments a
    LEFT JOIN order_items oi USING (order_item_id)
    LEFT JOIN products p ON p.product_id = oi.product_id
    WHERE a.order_id = $1 AND a.retired_at IS NULL ORDER BY oi.line_no NULLS FIRST, a.attachment_id`, [id]);
  // Length check photos are kept apart from drawings. Drawings added to an order wait for
  // their change order to be approved before they're on the cut sheet (Tyler 2026-12-22).
  order.photos = attachments.filter((a) => a.is_proof);
  order.attachments = attachments.filter((a) => !a.is_proof && !a.pending);
  order.pending_files = attachments.filter((a) => !a.is_proof && a.pending);
  for (const i of items) {
    i.attachments = order.attachments.filter((a) => a.order_item_id === i.order_item_id);
    i.photos = order.photos.filter((a) => a.order_item_id === i.order_item_id);
  }
  return order;
}

async function loadCatalog() {
  const { rows: products } = await query(`
    SELECT p.product_id AS id, p.name, p.category, p.pricing_unit AS unit, p.price_varies, p.taxable,
           p.needs_pitch AS pitches, p.is_cut_to_length, p.standard_length_in, p.max_length_in, p.girth_in AS girth, p.no_color, p.needs_dims, p.needs_drawing,
           p.flat_extra_in AS flat_extra, p.price_per_flat_in AS rate, cp.unit_price AS price,
           pp.coverage_width_in AS cov, pp.min_coverage_in AS cov_min, pp.max_coverage_in AS cov_max, pp.coil_extra_in AS coil_extra,
           COALESCE(p.coil_width_in, pp.coil_width_in) AS coil_width, pp.fastening::text AS fastening, p.profile_id, pp.name AS profile_name, g.gauge,
           pp.seam_type, pp.has_rib, pp.picture, pp.blurb,
           pp.closure_product_id AS closure_id, pp.outer_closure_product_id AS outer_closure_id, pp.vented_closure_product_id AS vented_closure_id
    FROM products p
    LEFT JOIN v_current_prices cp USING (product_id)
    LEFT JOIN panel_profiles pp USING (profile_id)
    LEFT JOIN gauges g USING (gauge_id)
    WHERE p.active AND p.category <> 'delivery'
    ORDER BY array_position(enum_range(NULL::product_category), p.category), p.name`);
  const { rows: colors } = await query(`
    SELECT color_id AS id, name, label, supplier_name AS supplier, finish, finish_label, upcharge_pct AS upcharge,
           -- The gauges a color is stocked in; none listed = any gauge.
           (SELECT array_agg(g.gauge ORDER BY g.gauge) FROM color_gauges cg JOIN gauges g USING (gauge_id) WHERE cg.color_id = v_colors.color_id) AS gauges,
           -- Flat sheet price in this color, by gauge (supplier sheets, 35% margin; Tyler 2026-11-19).
           (SELECT json_object_agg(f.gauge, f.price) FROM v_flat_sheet_prices f WHERE f.color_id = v_colors.color_id) AS flat
    FROM v_colors WHERE active AND NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.supplier_id = v_colors.supplier_id AND NOT s.active) ORDER BY supplier_name NULLS FIRST, name, finish_sort`);
  const { rows: customers } = await query(`
    SELECT c.customer_id AS id, c.display_name AS name, c.phone, c.email, c.default_fulfillment, c.tax_exempt,
           COALESCE(c.premium_pct, tp.premium_pct, 0) AS premium,
           -- Pricing agreements in force (Tyler 2026-12-22): replace the premium on their lines.
           (SELECT json_agg(json_build_object('product_id', a.product_id, 'category', a.category, 'pct', a.adjust_pct))
              FROM pricing_agreements a WHERE a.customer_id = c.customer_id AND ${CustomerTypes.AGREEMENT_ACTIVE}) AS agreements,
           -- Portal logins, for "Who it's for" on the quote form.
           (SELECT json_agg(json_build_object('id', l.login_id, 'name', l.full_name, 'sees_all', l.sees_all) ORDER BY l.full_name)
              FROM customer_logins l WHERE l.customer_id = c.customer_id AND l.active) AS logins,
           -- Sales reps used on this customer's quotes before, as suggestions.
           (SELECT array_agg(DISTINCT o.sales_rep) FROM orders o WHERE o.customer_id = c.customer_id AND o.sales_rep IS NOT NULL) AS reps
    FROM customers c LEFT JOIN customer_type_premiums tp USING (customer_type)
    WHERE c.active ORDER BY lower(c.display_name)`);
  const { rows: [sp] } = await query("SELECT value FROM app_settings WHERE key = 'sized_trim_pricing'");
  return {
    products, colors, customers, default_tax_rate: await defaultTaxRate(), sized_pricing: sp ? sp.value : 'per_inch',
    setup_fee: await setupFee(),
    screw_rules: await loadScrewRules(),
  };
}

// Which screw goes with which panels and framing (Admin > Screws).
async function loadScrewRules(db = { query }) {
  const { rows } = await db.query(`
    SELECT r.profile_id, r.item_product_id, r.framing, r.panel_system, r.length_label, r.option_label, r.product_id,
           r.basis, r.qty, r.spacing_in, r.color_match, r.is_default,
           p.name AS product_name, p.pricing_unit::text AS unit, p.category::text AS category,
           p.pack_size, cp.unit_price AS price
    FROM screw_rules r LEFT JOIN products p USING (product_id) LEFT JOIN v_current_prices cp USING (product_id)
    ORDER BY r.profile_id, r.item_product_id, r.framing, r.sort_order, r.screw_rule_id`);
  return rows;
}

// ---------------------------------------------------------------------------
// Saving (JSON posted by public/order-form.js)
// ---------------------------------------------------------------------------
// One error class for messages meant for the person (shared with change orders).
const { UserError } = ChangeOrders;

const text = (v, max) => {
  if (typeof v !== 'string' || v.trim() === '') return null;
  if (max && v.trim().length > max) throw new UserError(`Text is too long (max ${max} characters).`);
  return v.trim();
};
const amount = (v, label) => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UserError(`${label} must be zero or more.`);
  return Math.round(n * 100) / 100;
};
const blank = (v) => v === null || v === undefined || v === '';
const isoDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

// Machine setup fee on quotes with standing seam or Board & Batten (Tyler 2026-12-01).
async function setupFee() {
  const { rows: [r] } = await query("SELECT value FROM app_settings WHERE key = 'machine_setup_fee'");
  return r ? Number(r.value) : 0;
}

async function defaultTaxRate() {
  const { rows: [r] } = await query("SELECT value FROM app_settings WHERE key = 'sales_tax_rate'");
  return r ? Number(r.value) : 0;
}

const discountPct = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new UserError('Discount percent must be from 0 to 100.');
  return Math.round(n * 1000) / 1000;
};
const discountLabel = (o) => (o.discount_pct !== null && o.discount_pct !== undefined ? `Discount (${Number(o.discount_pct)}%)` : 'Discount');
const taxRate = (v) => {
  const n = blank(v) ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || n >= 100) throw new UserError('Sales tax must be a percent from 0 to 99.');
  return Math.round(n * 1000) / 1000;
};

// In-house changes to the figured closure counts: { product id: whole pieces, 0 or more }.
function closureQty(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const [k, n] of Object.entries(v)) {
    if (!(Number(k) > 0) || n === '' || n === null) continue;
    if (!(Number.isInteger(Number(n)) && Number(n) >= 0)) throw new UserError('Closure quantities must be whole numbers.');
    out[Number(k)] = Number(n);
  }
  return Object.keys(out).length ? out : null;
}

function parseHeader(b) {
  const customerId = Number(b.customer_id);
  if (!Number.isInteger(customerId) || customerId <= 0) throw new UserError('Pick a customer.');
  return {
    customer_id: customerId,
    customer_login_id: Number(b.customer_login_id) > 0 ? Number(b.customer_login_id) : null,
    job_name: text(b.job_name),
    po_number: text(b.po_number),
    // The customer's sales rep (Tyler 2026-11-20).
    sales_rep: text(b.sales_rep, 100),
    job_address_text: text(b.job_address_text),
    contact_phone: text(b.contact_phone),
    contact_email: text(b.contact_email),
    fulfillment: FULFILLMENTS.includes(b.fulfillment) ? b.fulfillment : 'pickup',
    need_by: isoDate(b.need_by),
    auto_screws: b.auto_screws === true || b.auto_screws === 'true',
    framing: b.framing === 'steel' ? 'steel' : 'wood',
    screw_length: text(b.screw_length),
    trim_screws_for: ['through_fastened', 'concealed', 'none'].includes(b.trim_screws_for) ? b.trim_screws_for : null,
    closures: ['standard', 'vented'].includes(b.closures) ? b.closures : 'none',
    accessories_checked: b.accessories_checked === true || b.accessories_checked === 'true',
    closure_qty: closureQty(b.closure_qty),
    delivery_charge: amount(b.delivery_charge, 'Delivery charge'),
    // Typed by the office (0 = waived) is kept; blank = figure it from the miles (finding 6).
    delivery_charge_manual: !blank(b.delivery_charge) && (b.delivery_charge_manual === true || b.delivery_charge_manual === 'true'),
    // Blank = the standard fee (when the quote has standing seam or Board & Batten).
    setup_charge: blank(b.setup_charge) ? null : amount(b.setup_charge, 'Machine setup'),
    discount_amount: amount(b.discount_amount, 'Discount'),
    // Percent off the materials (Tyler 2026-12-02); the database keeps discount_amount equal to it.
    discount_pct: blank(b.discount_pct) ? null : discountPct(b.discount_pct),
    tax_rate: taxRate(b.tax_rate),
    tax_exempt: blank(b.tax_exempt) ? null : b.tax_exempt === true || b.tax_exempt === 'true',
    customer_memo: text(b.customer_memo, 1000),
    internal_notes: text(b.internal_notes, 4000),
    completed_by: text(b.completed_by),
    inspected_by: text(b.inspected_by),
  };
}

// Standing seam finish between the seams (Tyler 2026-12-01): New Tech rib rollers RR1 and RR6.
const RIBS = { flat: 'Flat', bead: 'Bead rib', striation: 'Striations' };
const ribText = (i) => (i.rib ? RIBS[i.rib] : '');

// Roof pitch on a line (Tyler 2026-11-12): "4:12", or "4:12 to 1:12" for a pitch break.
// Takes "4", "4:12" or "4/12" for each pitch. Blank is allowed on a quote.
const PITCH = /^(\d{1,2}(?:\.\d{1,2})?)(?:\s*[:/]\s*12)?$/;
function parsePitch(value, count, what) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  const parts = s.split(/\s+to\s+/i);
  if (parts.length !== count) {
    throw new UserError(`${what}: enter ${count === 2 ? 'both roof pitches, e.g. 4:12 to 1:12' : 'the roof pitch, e.g. 4:12'}.`);
  }
  return parts.map((x) => {
    const m = x.trim().match(PITCH);
    if (!m || !(Number(m[1]) > 0) || Number(m[1]) > 24) throw new UserError(`${what}: "${x.trim()}" isn't a roof pitch. Enter it like 4:12.`);
    return `${Number(m[1])}:12`;
  }).join(' to ');
}

// Size of a made-to-fit item like a chimney cap (Tyler 2026-11-19): the top's length and
// width and the side height, in inches, kept as 'Top 30" x 24", sides 6"'. Blank is allowed on a quote.
function parseDims(d, what) {
  const vals = ['top_l', 'top_w', 'side_h'].map((k) => String((d && d[k]) ?? '').trim());
  if (vals.every((v) => !v)) return null;
  const n = vals.map(Number);
  if (vals.some((v) => !v) || n.some((x) => !(x > 0) || x >= 200)) {
    throw new UserError(`${what}: enter the top length, top width and side height in inches.`);
  }
  return `Top ${n[0]}" x ${n[1]}", sides ${n[2]}"`;
}

function parseSections(b, productsById) {
  if (!Array.isArray(b.sections)) throw new UserError('The order has no sections.');
  return b.sections.map((s, si) => {
    const area = AREAS.includes(s.area) ? s.area : 'other';
    const where = (n) => `${AREA_LABEL[area]}${s.label ? ` (${s.label})` : ''}, line ${n}`;
    const items = (Array.isArray(s.items) ? s.items : []).map((it, ii) => {
      const p = productsById.get(Number(it.product_id));
      if (!p) throw new UserError(`${where(ii + 1)}: pick a product.`);
      const pieces = Number(it.pieces);
      if (!(pieces > 0)) throw new UserError(`${where(ii + 1)}: quantity must be more than zero.`);
      if (pieces >= 1e7) throw new UserError(`${where(ii + 1)}: a quantity of ${it.pieces} looks wrong.`);
      const length = blank(it.length_in) ? null : Number(it.length_in);
      if (length !== null && !(length > 0)) throw new UserError(`${where(ii + 1)}: length must be more than zero.`);
      if (length >= 1e6) throw new UserError(`${where(ii + 1)}: a length of ${Math.round(length / 12).toLocaleString('en-US')}' looks wrong. Check the feet and inches boxes.`);
      if (length !== null && p.max_length_in && length > p.max_length_in) {
        throw new UserError(`${where(ii + 1)}: ${p.name} can be at most ${p.max_length_in / 12}' long.`);
      }
      if (['sqft', 'lf'].includes(p.unit) && length === null) {
        throw new UserError(`${where(ii + 1)}: ${p.name} needs a length.`);
      }
      let width = blank(it.width_in) ? null : Number(it.width_in);
      if (TrimPrice.flatPriced(p) && !(width > 0)) {
        throw new UserError(p.category === 'custom_trim' ? `${where(ii + 1)}: enter the girth (flat width in inches) for custom trim.`
          : `${where(ii + 1)}: enter the flat width (inches) for ${p.name}.`);
      }
      // Any trim (and anything with a standard flat width) takes a flat width: wider or
      // narrower ridge cap is priced by it; other trim just tells the shop the strip.
      const sized = p.unit === 'each' && (p.girth > 0 || p.category === 'trim');
      if (width !== null && !(width > 0)) throw new UserError(`${where(ii + 1)}: width must be more than zero.`);
      if (width >= 1000) throw new UserError(`${where(ii + 1)}: a width of ${it.width_in}" looks wrong. Widths are in inches.`);
      if (p.category !== 'panel' && !TrimPrice.flatPriced(p) && !sized) width = null;
      const price = blank(it.unit_price) ? null : Number(it.unit_price);
      if (price === null || !(price >= 0)) throw new UserError(`${where(ii + 1)}: ${p.name} needs a price.`);
      if (price >= 1e7) throw new UserError(`${where(ii + 1)}: a price of $${it.unit_price} looks wrong.`);
      return {
        order_item_id: Number(it.order_item_id) || null,
        product: p,
        // An item that doesn't come in colors never keeps one (Tyler 2026-11-19).
        color_id: p.no_color ? null : Number(it.color_id) || null,
        pieces,
        length_in: length,
        width_in: width,
        unit_price: price,
        description: text(it.description, 4000),
        screw_option: text(it.screw_option),
        qbo_item_id: text(it.qbo_item_id),
        pitch: p.pitches ? parsePitch(it.pitch, p.pitches, `${where(ii + 1)}: ${p.name}`) : null,
        dims: p.needs_dims ? parseDims(it.dims, `${where(ii + 1)}: ${p.name}`) : null,
        // Standing seam rib finish (Tyler 2026-12-01); blank is allowed on a quote.
        rib: p.has_rib && RIBS[it.rib] ? it.rib : null,
        // The form's key for the line, so files picked on it can follow it once it's saved.
        ckey: text(it.ckey, 40),
      };
    });
    return {
      section_id: Number(s.section_id) || null, area, label: text(s.label), sort_order: si + 1, items,
      is_auto: s.auto === true,
      is_closures: s.auto === true && s.label === 'Closures',
    };
  });
}

// With automatic screws on, the Screws section is rebuilt from the panel lines
// every save (whatever the form sent for it). With it off, the screw lines are
// ordinary lines the person can change.
async function withScrews(sections, header, productsById) {
  const auto = sections.find((s) => s.is_auto && !s.is_closures);
  const rest = withClosures(sections.filter((s) => !s.is_auto), sections.find((s) => s.is_closures), header, productsById);
  if (!header.auto_screws) {
    if (auto) rest.push({ ...auto, is_auto: false });
    return rest;
  }
  const lines = rest.filter((s) => !s.is_auto).flatMap((s) => s.items.map((i) => ({ ...i, area: s.area, product_id: i.product.id })));
  const { lines: screws, needsTrimChoice } = Screws.figure(lines, productsById, await loadScrewRules(),
    { framing: header.framing, length: header.screw_length, trimFor: header.trim_screws_for });
  if (needsTrimChoice) {
    throw new UserError('Pick which screws the trim gets ("Trim screws for", in the Screws section at the bottom).');
  }
  const added = auto ? auto.items.map((i) => ({ ...i, is_added: true })) : [];
  if (!screws.length && !added.length) return rest;
  const items = screws.map((l) => {
    const p = productsById.get(l.product_id);
    if (l.unit_price === '') {
      throw new UserError(`${p.name} has no price yet. Set it on the Price list, or untick "Figure screws automatically".`);
    }
    if (!(l.pieces > 0)) {
      throw new UserError(`Couldn't figure ${p.name}. Untick "Figure screws automatically" and add them as lines.`);
    }
    return {
      order_item_id: null, product: p, color_id: p.no_color ? null : l.color_id, pieces: l.pieces, length_in: null, width_in: null,
      unit_price: l.unit_price, description: l.description, screw_option: null,
    };
  });
  return [...rest, {
    section_id: auto ? auto.section_id : null, area: 'other', label: 'Screws',
    sort_order: rest.length + 1, items: [...items, ...added], is_auto: true,
  }];
}

// Closures for PBR and Tuff Rib panels (1 inside, 1 outside per panel) go in their own
// automatic section, rebuilt every save from the quote's "Closures" choice.
function withClosures(rest, auto, header, productsById) {
  const lines = rest.flatMap((s) => s.items).map((i) => ({ ...i, product_id: i.product.id }));
  const { lines: figured, missing } = Screws.closures(lines, productsById, header.closures);
  if (missing.length) {
    throw new UserError(`No ${header.closures === 'vented' ? 'vented ' : ''}closure is set up for ${missing.join(' or ')}. Pick "No closures" and add them as lines.`);
  }
  const added = auto ? auto.items.map((i) => ({ ...i, is_added: true })) : [];
  const items = Screws.withClosureQty(figured, header.closure_qty).map((l) => {
    const p = productsById.get(l.product_id);
    if (l.unit_price === '') throw new UserError(`${p.name} has no price yet. Set it on the Price list, or pick "No closures".`);
    return {
      order_item_id: null, product: p, color_id: null, pieces: l.pieces, length_in: null, width_in: null,
      unit_price: l.unit_price, description: l.description, screw_option: null,
    };
  });
  if (!items.length && !added.length) return rest;
  return [...rest, {
    section_id: auto ? auto.section_id : null, area: 'other', label: 'Closures',
    sort_order: rest.length + 1, items: [...items, ...added], is_auto: true,
  }];
}

// `who` names the person saving when it isn't a staff sign-in (the customer portal).
// keys: filled with { the form's line key: saved line id }, for uploading files to new lines.
// autoDelivery: always figure the delivery charge from the miles (customer quotes).
// noSetupFee: don't add the machine setup fee (estimates brought in from QuickBooks).
// Once a quote is an order, the edit form's Save goes through change orders (src/change-orders.js):
//   preview: do the save in a transaction, then roll it back and throw ChangeOrders.Preview
//     with the order before and after, to see what it would change.
//   applying: an approved change order is being applied (any status it may change).
//   correction: ...a correction to a completed order.
//   after(db): runs in the same transaction, before it's committed.
async function saveOrder(orderId, body, {
  who = userName(), extra = {}, keys = null, autoDelivery = false, noSetupFee = false,
  preview = false, applying = false, correction = false, after = null,
} = {}) {
  const header = { ...parseHeader(body), ...extra };
  header.updated_by = who;
  if (!orderId) header.created_by = who;
  const { rows: prodRows } = await query(`
    SELECT p.product_id AS id, p.name, p.category, p.pricing_unit AS unit, p.taxable, p.max_length_in,
           p.needs_pitch AS pitches, p.girth_in AS girth, p.no_color, p.needs_dims, p.price_per_flat_in AS rate, p.profile_id, pp.name AS profile_name, pp.coverage_width_in AS cov,
           pp.fastening::text AS fastening, pp.seam_type, pp.has_rib, p.standard_length_in,
           pp.closure_product_id AS closure_id, pp.outer_closure_product_id AS outer_closure_id, pp.vented_closure_product_id AS vented_closure_id, cp.unit_price AS price
    FROM products p LEFT JOIN panel_profiles pp USING (profile_id) LEFT JOIN v_current_prices cp USING (product_id)`);
  // Figured screws and closures carry the customer's type premium, like the other lines.
  const pricing = await CustomerTypes.pricingFor(header.customer_id);
  for (const p of prodRows) p.price = CustomerTypes.withPremium(p.price, CustomerTypes.pctFor(pricing, p));
  const productsById = new Map(prodRows.map((p) => [p.id, p]));
  // "Who it's for" must be one of this customer's logins.
  if (header.customer_login_id) {
    const { rows: [ok] } = await query('SELECT 1 FROM customer_logins WHERE login_id = $1 AND customer_id = $2',
      [header.customer_login_id, header.customer_id]);
    if (!ok) header.customer_login_id = null;
  }
  const sections = await withScrews(parseSections(body, productsById), header, productsById);
  // Delivery and Run on site happen at the job, so they need its address (Tyler 2026-11-12).
  if (atJob(header.fulfillment) && !header.job_address_text) {
    throw new UserError(`Enter the job address for ${header.fulfillment === 'delivery' ? 'delivery' : 'Run on site'}.`);
  }
  // Run on site is for standing seam and Board & Batten (the concealed-fastener panels).
  const concealed = sections.some((s) => s.items.some((i) => i.product && i.product.fastening === 'concealed'));
  if (header.fulfillment === 'run_on_site' && !concealed) {
    throw new UserError('Run on site is for standing seam or Board & Batten panels. Add those panels, or pick Pickup or Delivery.');
  }
  // Machine setup fee with standing seam or Board & Batten (Tyler 2026-12-01): the standard fee
  // unless the office typed another amount (0 waives it); a customer's quote always gets ours.
  if (!concealed) header.setup_charge = 0;
  else if (noSetupFee) header.setup_charge = header.setup_charge ?? 0;
  else if (autoDelivery || header.setup_charge === null) {
    // Orders placed before the fee existed don't pick it up when they're edited.
    const { rows: [cur] } = orderId ? await query('SELECT status, setup_charge FROM orders WHERE order_id = $1', [orderId]) : { rows: [] };
    header.setup_charge = !cur || cur.status === 'quote' ? await setupFee() : cur.setup_charge;
  }
  // Delivery charge from the miles, when it isn't set (or it's a customer's quote: always ours).
  // Run on site is charged the same as a delivery (Tyler 2026-12-01).
  if (autoDelivery) header.delivery_charge_manual = false;
  if (atJob(header.fulfillment) && (autoDelivery || (!header.delivery_charge_manual && !header.delivery_charge))) {
    const d = await Delivery.quote(header.job_address_text);
    if (d.charge !== undefined) {
      header.delivery_charge = d.charge;
      header.delivery_miles = d.miles;
    }
  } else if (!atJob(header.fulfillment) && autoDelivery) {
    header.delivery_charge = 0;
  }

  let correcting = false;
  return tx(async (db) => {
    const cols = Object.keys(header);
    // What the customer approves: if the lines or charges change, they answer again.
    const fingerprint = async () => (await db.query(`
      SELECT (SELECT string_agg(concat_ws(':', product_id, color_id, pieces, length_in, width_in, unit_price), ',' ORDER BY line_no)
              FROM order_items WHERE order_id = $1) || '|' || t.grand_total AS f
      FROM v_order_totals t WHERE t.order_id = $1`, [orderId])).rows[0]?.f;
    const before = orderId ? await fingerprint() : null;
    const snapBefore = preview ? await Revisions.snapshot(db, orderId) : null;
    if (orderId) {
      // A correction being applied opens the invoiced lines for this one save.
      if (correction) await db.query('UPDATE orders SET correcting = true WHERE order_id = $1', [orderId]);
      const { rows: [cur] } = await db.query('SELECT status, correcting, edit_version FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
      if (!cur) throw new UserError('Order not found.');
      // A tab opened before someone else saved, changed the status or approved a change can't
      // save over it (finding 21). An approved change order is applied as it was approved.
      const seen = body.edit_version;
      if (!applying && seen !== undefined && seen !== null && seen !== '' && Number(seen) !== Number(cur.edit_version)) {
        throw new UserError('Someone changed this order after you opened it, so your changes were not saved. Copy anything you typed, open the order again and make the change there.');
      }
      correcting = cur.correcting && CORRECTABLE.includes(cur.status);
      if (!EDITABLE.includes(cur.status) && !correcting && !applying) {
        throw new UserError(`This order is ${STATUS_LABEL[cur.status].toLowerCase()} and can't be edited. Reopen it first.`);
      }
      await db.query(`UPDATE orders SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, edit_version = edit_version + 1
                      WHERE order_id = $${cols.length + 1}`, [...cols.map((c) => header[c]), orderId]);
    } else {
      const { rows: [o] } = await db.query(`
        INSERT INTO orders (${cols.join(', ')}, quote_expires_on)
        -- Quotes are good for two weeks from the day they're written (Tyler 2026-11-09).
        VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, current_date + 14)
        RETURNING order_id`, cols.map((c) => header[c]));
      orderId = o.order_id;
    }

    // Lines and sections are updated in place (not deleted and re-added) so
    // that production records pointing at a line stay attached to it.
    const keepItems = sections.flatMap((s) => s.items.map((i) => i.order_item_id)).filter(Boolean);
    const keepSections = sections.map((s) => s.section_id).filter(Boolean);
    try {
      await db.query('DELETE FROM order_items WHERE order_id = $1 AND NOT (order_item_id = ANY($2::bigint[]))',
        [orderId, keepItems]);
    } catch (err) {
      if (err.code === '23503') throw new UserError('A line you removed already has production logged or bundles shipped, so it can\'t be deleted. Change its quantity instead.');
      throw err;
    }
    await db.query('DELETE FROM order_sections WHERE order_id = $1 AND NOT (section_id = ANY($2::bigint[]))',
      [orderId, keepSections]);
    // Park existing line numbers out of the way so renumbering can't collide.
    await db.query('UPDATE order_items SET line_no = -line_no WHERE order_id = $1', [orderId]);

    let lineNo = 0;
    for (const s of sections) {
      let sectionId = s.section_id;
      if (sectionId) {
        const r = await db.query(`UPDATE order_sections SET area = $1, label = $2, sort_order = $3, is_auto = $6
                                  WHERE section_id = $4 AND order_id = $5`,
        [s.area, s.label, s.sort_order, sectionId, orderId, !!s.is_auto]);
        if (!r.rowCount) sectionId = null;
      }
      if (!sectionId) {
        const { rows: [r] } = await db.query(`INSERT INTO order_sections (order_id, area, label, sort_order, is_auto)
                                              VALUES ($1, $2, $3, $4, $5) RETURNING section_id`,
        [orderId, s.area, s.label, s.sort_order, !!s.is_auto]);
        sectionId = r.section_id;
      }
      for (const it of s.items) {
        lineNo += 1;
        const vals = [sectionId, lineNo, it.product.id, it.color_id, it.pieces, it.length_in,
          it.width_in, it.unit_price, it.description, it.screw_option, !!it.is_added, it.qbo_item_id || null, it.pitch || null, it.dims || null, it.rib || null];
        let itemId = it.order_item_id;
        if (itemId) {
          const r = await db.query(`
            UPDATE order_items oi SET section_id = $1, line_no = $2, product_id = $3, color_id = $4,
                   pieces = $5, length_in = $6,
                   width_in = COALESCE($7, (SELECT pp.coverage_width_in FROM products p
                                            JOIN panel_profiles pp USING (profile_id)
                                            WHERE p.product_id = $3)),
                   unit_price = $8, description = $9, screw_option = $10, is_added = $11, pitch = $13, dims = $14, rib = $15,
                   -- The QuickBooks item a line came from stays with it while it's the same product.
                   qbo_item_id = CASE WHEN oi.product_id = $3 THEN COALESCE($12, oi.qbo_item_id) ELSE $12 END,
                   pricing_unit = p.pricing_unit, taxable = p.taxable,
                   per_length_in = CASE WHEN p.pricing_unit = 'each' THEN p.standard_length_in END,
                   per_width_in = CASE WHEN p.pricing_unit = 'each' AND $7::numeric IS NOT NULL
                                       THEN (fn_sized_trim_basis(p.product_id, $7::numeric)).per_width END,
                   width_add_in = CASE WHEN p.pricing_unit = 'each' AND $7::numeric IS NOT NULL
                                       THEN (fn_sized_trim_basis(p.product_id, $7::numeric)).width_add END
            FROM products p
            WHERE p.product_id = $3 AND oi.order_item_id = $16 AND oi.order_id = $17`,
          [...vals, itemId, orderId]);
          if (!r.rowCount) itemId = null;
        }
        if (!itemId) {
          const { rows: [r] } = await db.query(`
            INSERT INTO order_items (order_id, section_id, line_no, product_id, color_id, pieces,
                                     length_in, width_in, unit_price, description, screw_option, is_added, qbo_item_id, pitch, dims, rib)
            VALUES ($16, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING order_item_id`, [...vals, orderId]);
          itemId = r.order_item_id;
        }
        if (keys && it.ckey) keys[it.ckey] = itemId;
        if (it.product.category === 'custom_trim') {
          await db.query(`
            INSERT INTO order_item_trim_specs (order_item_id, girth_in) VALUES ($1, $2)
            ON CONFLICT (order_item_id) DO UPDATE SET girth_in = EXCLUDED.girth_in`, [itemId, it.width_in]);
        } else {
          await db.query('DELETE FROM order_item_trim_specs WHERE order_item_id = $1', [itemId]);
        }
      }
    }
    // Lines may have changed, so any pack checks have to be done again (not on a
    // correction: that order already went out).
    // Bundles already on a shipment are delivery history and are never touched (finding 25).
    const SHIPPED = 'EXISTS (SELECT 1 FROM shipment_bundles sb JOIN order_bundles ob USING (bundle_id) WHERE ob.order_item_id = oi.order_item_id)';
    if (!correcting) {
      await db.query(`UPDATE order_items oi SET packed_at = NULL, packed_by = NULL WHERE order_id = $1 AND packed_at IS NOT NULL AND NOT ${SHIPPED}`, [orderId]);
      await db.query(`UPDATE order_bundles b SET packed_at = NULL, packed_by = NULL FROM order_items oi
        WHERE oi.order_item_id = b.order_item_id AND oi.order_id = $1 AND b.packed_at IS NOT NULL AND NOT ${SHIPPED}`, [orderId]);
    }
    // Bundles that no longer add up to their line's pieces are split again (not shipped ones).
    await db.query(`DELETE FROM order_bundles b USING order_items oi
      WHERE oi.order_item_id = b.order_item_id AND oi.order_id = $1 AND NOT ${SHIPPED}
        AND oi.pieces <> (SELECT sum(pieces) FROM order_bundles x WHERE x.order_item_id = oi.order_item_id)`, [orderId]);
    // A correction is done once it's saved: the order locks again, supplies taken from
    // stock follow the new lines, and the record keeps the new total.
    if (correcting) {
      await db.query('UPDATE orders SET correcting = false WHERE order_id = $1', [orderId]);
      await db.query(`UPDATE order_corrections SET saved_at = now(),
          total_after = (SELECT grand_total FROM v_order_totals WHERE order_id = $1)
        WHERE correction_id = (SELECT max(correction_id) FROM order_corrections WHERE order_id = $1 AND saved_at IS NULL)`, [orderId]);
      await syncOrderSupplies(db, orderId, who);
    }
    if (before && before !== await fingerprint()) {
      await db.query(`UPDATE orders SET customer_decision = NULL, customer_decided_at = NULL, customer_decided_by = NULL,
        customer_decision_note = NULL, customer_decline_reason = NULL WHERE order_id = $1 AND status = 'quote'`, [orderId]);
    }
    if (after) await after(db, orderId);
    if (preview) throw new ChangeOrders.Preview(snapBefore, await Revisions.snapshot(db, orderId));
    return orderId;
  });
}

const dbMessage = (err) => {
  if (err instanceof UserError) return err.message;
  if (err.code === 'P0001' || err.code === '23514') return err.message; // trigger / check messages
  if (err.code === '22003') return 'A number on this quote is far too big (a quantity, length, width, price or total). Check for a typo.';
  return null;
};

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------
router.get('/', async (req, res) => {
  const q = (req.query.q || '').trim();
  // A search looks through every quote and order, whatever tab was open (Tyler 2026-11-17).
  const tab = q ? 'all' : (TABS[req.query.tab] ? req.query.tab : 'open');
  const { rows } = await query(`
    SELECT o.order_id, o.order_number, o.job_name, o.po_number, o.status, o.ordered_on, o.need_by, o.invoice_paid_at,
           o.fulfillment, o.customer_decision, o.from_portal, o.staff_seen_at, c.display_name AS customer_name, t.grand_total
    FROM orders o JOIN customers c USING (customer_id) JOIN v_order_totals t USING (order_id)
    WHERE ${TABS[tab].where}
      AND ($1 = '' OR o.order_number ILIKE '%' || $1 || '%' OR o.job_name ILIKE '%' || $1 || '%'
           OR o.po_number ILIKE '%' || $1 || '%' OR c.display_name ILIKE '%' || $1 || '%' OR o.sales_rep ILIKE '%' || $1 || '%')
    ORDER BY ${TABS[tab].order || 'o.need_by NULLS LAST, o.order_id DESC'}`, [q]);
  const prices = can('prices');
  const { rows: [waiting] } = await query(`SELECT count(*)::int AS n FROM orders o WHERE ${Waiting.WAITING}`);
  res.send(layout({
    title: 'Orders', active: '/orders',
    body: html`
    <div class="page-head">
      <h1>Orders</h1>
      ${can('quotes') ? html`<a class="btn primary" href="/orders/new">+ New quote</a>` : ''}
    </div>
    ${waiting.n && tab !== 'waiting' && (can('approve') || can('quotes')) ? html`<div class="notice">${waiting.n === 1 ? 'A customer quote is' : `${waiting.n} customer quotes are`}
      waiting on you (sent from the portal, or approved by the customer). <a href="?tab=waiting">See ${waiting.n === 1 ? 'it' : 'them'}</a>.</div>` : ''}
    ${tab === 'expired' ? html`<p class="muted">Quotes past their "good until" date. Open one and press <strong>Reopen with today's prices</strong>
      if the customer calls back.</p>` : ''}
    <div class="tabs">${Object.entries(TABS).map(([k, t]) =>
      html`<a href="?tab=${k}" class="${k === tab ? 'active' : ''}">${t.label}</a>`)}</div>
    <form class="search">
      <input name="q" value="${q}" placeholder="Search all quotes and orders: #, job, PO or customer"><button class="btn">Search</button>
      ${q ? html` <a href="/orders">Clear</a>` : ''}</form>
    ${q ? html`<p class="muted small">Searching every quote and order, of any status.</p>` : ''}
    <table class="list">
      <thead><tr><th>Order #</th><th>Customer</th><th>Job</th><th>PO</th><th>Status</th>
        <th>Need by</th><th></th>${prices ? html`<th class="num">Total</th>` : ''}</tr></thead>
      <tbody>${rows.length ? rows.map((o) => html`
        <tr><td><a href="/orders/${o.order_id}">${o.order_number}</a>${o.from_portal && !o.staff_seen_at && o.status === 'quote' ? html` <span class="nav-badge">new</span>` : ''}</td><td>${o.customer_name}</td>
        <td>${o.job_name}</td><td>${o.po_number}</td><td>${statusBadge(o.status, o.invoice_paid_at)}${o.status === 'quote' && o.customer_decision
          ? html` <span class="muted small">${o.customer_decision === 'approved' ? 'customer approved' : 'customer declined'}</span>` : ''}</td>
        <td>${date(o.need_by)}</td><td>${fulfillLabel(o.fulfillment)}</td>
        ${prices ? html`<td class="num">${money(o.grand_total)}</td>` : ''}</tr>`)
      : html`<tr><td colspan="8" class="empty">No orders here.</td></tr>`}</tbody>
    </table>`,
  }));
});

function formPage(res, { title, order, catalog }) {
  res.send(layout({
    title, active: '/orders',
    body: html`
    <h1>${title}</h1>
    <div id="order-form" class="order-form"><p class="muted">Loading…</p></div>
    <script>window.ORDER_FORM = ${jsonForScript({ order, ...catalog })};</script>`,
    scripts: ['/combo.js', '/screws.js', '/trim-price.js', '/coil-need.js', '/order-form.js', '/vendor/pdfjs/pdf.min.js', '/line-pdfs.js'],
  }));
}

router.get('/new', need('quotes'), async (req, res) => {
  const catalog = await loadCatalog();
  const customerId = Number(req.query.customer_id) || null;
  const cust = catalog.customers.find((c) => c.id === customerId);
  formPage(res, {
    title: 'New quote',
    catalog,
    order: {
      order_id: null,
      customer_id: customerId,
      fulfillment: cust ? cust.default_fulfillment : 'pickup',
      tax_rate: catalog.default_tax_rate,
      tax_exempt: cust ? cust.tax_exempt : false,
      auto_screws: true, closures: 'standard',
      framing: 'wood',
      contact_phone: cust?.phone || null,
      contact_email: cust?.email || null,
      sections: [{ area: 'roof', items: [] }, { area: 'wall', items: [] }, { area: 'trim', items: [] }],
    },
  });
});

router.get('/:id(\\d+)/edit', need('quotes'), async (req, res) => {
  const order = await loadOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  if (!EDITABLE.includes(order.status) && !(order.correcting && CORRECTABLE.includes(order.status))) {
    return res.redirect(`/orders/${order.order_id}`);
  }
  // Colors since hidden from new orders still show on the lines that use them.
  const { rows: hidden } = await query(`
    SELECT color_id AS id, name, label, supplier_name AS supplier, finish, finish_label, upcharge_pct AS upcharge
    FROM v_colors WHERE NOT active
      AND color_id IN (SELECT color_id FROM order_items WHERE order_id = $1)`, [order.order_id]);
  order.hidden_colors = hidden;
  order.tax_exempt = order.tax_exempt_effective;
  if (order.status !== 'quote') order.open_co_no = (await ChangeOrders.openFor(order.order_id))?.co_no || null;
  formPage(res, { title: `Edit ${order.status === 'quote' ? 'quote' : 'order'} ${order.order_number}`, order, catalog: await loadCatalog() });
});

// The delivery charge for an address, for the quote form (Tyler 2026-11-12).
router.get('/delivery-charge', async (req, res) => res.json(await Delivery.quote(String(req.query.address || ''))));

const saveHandler = (getId) => async (req, res) => {
  try {
    const keys = {};
    const { rows: [was] } = getId(req) ? await query('SELECT status, from_portal, hpcm_confirmed_at FROM orders WHERE order_id = $1', [getId(req)]) : { rows: [] };
    // An order (not a quote) changes through a change order (Tyler 2026-12-22).
    if (was && was.status !== 'quote') {
      const id = getId(req);
      const out = await ChangeOrders.propose(id, req.body, userName());
      // Files picked on existing lines go to those lines; on new lines, to the whole order.
      for (const sec of req.body.sections || []) {
        for (const it of sec.items || []) if (it.ckey && Number(it.order_item_id) > 0) keys[it.ckey] = Number(it.order_item_id);
      }
      // PO #, notes and the like reach the QuickBooks invoice; a change order only once approved.
      if (out.kind === 'light') qbo.orderCompleted(id);
      const note = { none: 'Nothing changed.', light: 'Saved.',
        change: 'Saved as a change order. The order stays as it was until the change is approved.' }[out.kind];
      return res.json({ ok: true, redirect: `/orders/${id}?note=${encodeURIComponent(note)}${out.change_order_id ? '#change-order' : ''}`,
        order_id: id, keys, change_order_id: out.change_order_id || null });
    }
    const id = await saveOrder(getId(req), req.body, { keys });
    // The office saving a customer's portal quote confirms it for HPCM (Tyler 2026-11-12).
    if (was && was.from_portal && !was.hpcm_confirmed_at) await hpcmConfirm(id);
    // Reopened with today's prices: good for two more weeks.
    if (req.body.renew === true) {
      await query(`UPDATE orders SET quote_expires_on = (now() AT TIME ZONE 'America/Denver')::date + 14
        WHERE order_id = $1 AND status = 'quote'`, [id]);
    }
    // An order's QuickBooks invoice gets the changes (once it has one; quotes aren't sent).
    qbo.orderCompleted(id);
    res.json({ ok: true, redirect: `/orders/${id}`, order_id: id, keys });
  } catch (err) {
    const msg = dbMessage(err);
    if (msg) return res.status(400).json({ ok: false, error: msg });
    // Anything unexpected: say what it was, so it can be reported and fixed.
    console.error('Saving order failed', getId(req), JSON.stringify(req.body), err);
    res.status(500).json({ ok: false, error: `The server had a problem saving this quote (${err.message}). Nothing was saved. Please send this message to Claude.` });
  }
};
router.post('/', need('quotes'), saveHandler(() => null));
router.post('/:id(\\d+)', need('quotes'), saveHandler((req) => Number(req.params.id)));

// Deleting: only quotes and cancelled orders (cancel first), and only ones nothing
// was cut, checked out or invoiced against. Real orders are cancelled, not deleted.
const DELETABLE = ['quote', 'cancelled'];
router.post('/:id(\\d+)/delete', need('admin'), async (req, res) => {
  const id = Number(req.params.id);
  const fail = (msg) => res.redirect(`/orders/${id}?status_error=${encodeURIComponent(msg)}`);
  if (!typedDelete(req.body)) return fail('Not deleted: type DELETE to confirm.');
  const { rows: [o] } = await query('SELECT status, qbo_invoice_id FROM orders WHERE order_id = $1', [id]);
  if (!o) return res.status(404).send('Order not found');
  // An invoiced order (say, a test) can go once its QuickBooks invoice is deleted or voided there.
  if (o.status === 'invoiced') {
    const still = await qbo.invoiceStillOpen(o.qbo_invoice_id);
    if (still) return fail(`Delete or void invoice ${still} in QuickBooks first, then delete this order.`);
  } else if (!DELETABLE.includes(o.status)) return fail('Only quotes and cancelled orders can be deleted. Cancel it first.');
  const { rows: [open] } = await query('SELECT 1 FROM tool_rentals WHERE order_id = $1 AND returned_at IS NULL LIMIT 1', [id]);
  if (open) return fail('A rental tool on this order hasn\'t been returned yet.');
  try {
    await tx(async (db) => {
      // Supplies taken out for an invoiced order go back on the shelf first.
      if (o.status === 'invoiced') {
        await db.query("UPDATE orders SET status = 'cancelled', updated_by = $2 WHERE order_id = $1", [id, userName()]);
        await syncOrderSupplies(db, id, userName());
      }
      await db.query('DELETE FROM orders WHERE order_id = $1', [id]);
    });
  } catch (err) {
    // Delivery and coil history are kept (finding 25): an order that has either can't be deleted.
    if (err.code === '23503' && /shipment/.test(err.constraint || '')) return fail('Material on this order was already picked up or delivered, so it can\'t be deleted (it would lose the delivery record). Leave it as it is.');
    if (err.code === '23503') return fail('Coil was already run for this order, so it can\'t be deleted (it would lose the coil history). Leave it cancelled.');
    throw err;
  }
  res.redirect('/orders');
});

// HPCM confirms a quote a customer sent from the portal (Tyler 2026-11-12). Once the customer
// has also accepted it, a manager or admin of theirs can place the order in the portal.
async function hpcmConfirm(id) {
  const { rowCount } = await query(`UPDATE orders SET hpcm_confirmed_at = now(), hpcm_confirmed_by = $2
    WHERE order_id = $1 AND status = 'quote' AND from_portal AND hpcm_confirmed_at IS NULL`, [id, userName()]);
  if (rowCount) notices.quoteConfirmed(id);
  return rowCount > 0;
}
router.post('/:id(\\d+)/hpcm-confirm', need('quotes', 'approve'), async (req, res) => {
  const ok = await hpcmConfirm(Number(req.params.id));
  res.redirect(`/orders/${req.params.id}${ok ? `?note=${encodeURIComponent('Marked checked. It is still a quote; the customer places the order from the portal when their job is ready.')}` : ''}`);
});

router.post('/:id(\\d+)/status', async (req, res) => {
  const status = req.body.status;
  if (!SETTABLE.includes(status)) return res.status(400).send('Unknown status');
  const back = `/orders/${req.params.id}`;
  // An approved order needs a due date: it's what the shop board sorts by.
  const needBy = isoDate(req.body.need_by);
  const { rows: [cur] } = await query('SELECT status, need_by, current_rev, ordered_on FROM orders WHERE order_id = $1', [req.params.id]);
  if (!cur) return res.status(404).send('Order not found');
  if (!allowedStatuses(cur.status, cur).includes(status)) {
    return res.redirect(`${back}?status_error=${encodeURIComponent('Your account can\'t make that status change. Ask an Admin if you need it.')}`);
  }
  if (APPROVED.includes(status) && !cur.need_by && !needBy) {
    return res.redirect(`${back}?status_error=${encodeURIComponent('Set a Need-by date to approve this quote.')}`);
  }
  // Manufacturing specs (pitch, rib, size, drawings): one shared list (src/specs.js, finding 18).
  if (APPROVED.includes(status)) {
    const Specs = require('../specs');
    const msg = Specs.message(await Specs.missing({ query }, { orderId: Number(req.params.id) }), '(edit the quote) before approving');
    if (msg) return res.redirect(`${back}?status_error=${encodeURIComponent(msg)}`);
  }
  // Not Ready or Completed while a change waits or a work order isn't finished: checked again
  // inside the save with the order locked (src/order-status.js), this is the quick answer.
  if (['ready', 'completed'].includes(status)) {
    const open = await ChangeOrders.openFor(Number(req.params.id));
    if (open) return res.redirect(`${back}?status_error=${encodeURIComponent(`Change order CO-${open.co_no} is waiting (${ChangeOrders.stage(open).toLowerCase()}). Approve or withdraw it first.`)}#change-order`);
  }
  // Ready (or completed without going through Ready) needs a length check photo of every line.
  if (status === 'ready' || (status === 'completed' && !['ready', 'completed'].includes(cur.status))) {
    const missing = await proof.blockingPhotos(Number(req.params.id));
    if (missing.length) return res.redirect(`${back}?status_error=${encodeURIComponent(proof.missingText(missing))}#photos`);
  }
  // Why a quote was lost, for the Reports page.
  const lostReason = cur.status === 'quote' && status === 'cancelled' && LOST_REASONS[req.body.lost_reason]
    ? req.body.lost_reason : null;
  // Credit and margin (Tyler 2026-12-22): checked when a quote becomes an order, and credit hold
  // and the deposit before work starts or it goes out. Inside the transaction, with the customer
  // locked, so two orders at once can't both use the same credit.
  const stages = [];
  if (cur.status === 'quote' && APPROVED.includes(status)) stages.push('order');
  const finishing = ['ready', 'completed'].includes(status) && cur.status !== status;
  if (PRODUCE.includes(status) && !finishing) stages.push('produce');
  if (stages.includes('order')) await Controls.freshen(Number(req.params.id));
  try {
  await tx(async (db) => {
    const now = await OrderStatus.lock(db, Number(req.params.id));
    // Finding 14: an invoiced order's status box does nothing (and has no side effects), and a
    // page opened before the order moved on (another tab, another person) can't act on it.
    if (now.status === 'invoiced') throw new OrderStatus.StatusError('This order is invoiced. Use "Correct this order" to change it.');
    const seen = req.body.from_status || cur.status;
    if (now.status !== seen || now.status !== cur.status) {
      throw new OrderStatus.StatusError(`The order changed to ${STATUS_LABEL[now.status] || now.status} since this page was opened. Reload the page and try again.`);
    }
    if (now.status === status) throw new OrderStatus.StatusError(`It's already ${STATUS_LABEL[status] || status}.`);
    for (const stage of stages) await Controls.gate(db, Number(req.params.id), stage);
    // Ready means made, picked, through QC and packed (decision 8); Completed means it reached the
    // customer (decision 9): both need Pack & check and the photos.
    if (finishing) await OrderStatus.finishChecks(db, Number(req.params.id), userName(), { tickAll: req.body.tick_all === '1', leaving: ['ready', 'completed'].includes(status) });
    if (status === 'completed') {
      const { rows: open } = await db.query(`SELECT ship_no FROM shipments WHERE order_id = $1 AND status IN ('planned', 'scheduled', 'loaded', 'out', 'arrived')`, [Number(req.params.id)]);
      if (open.length) throw new OrderStatus.StatusError(`Shipment ${open.map((x) => x.ship_no).join(', ')} is still open. Finish it on the shipment page; the order completes when the last bundle is handed over.`);
    }
    if (status === 'cancelled') {
      // Cancelled: open shipments are called off; one that already handed material over can't be (decision 10).
      const Dispatch = require('../dispatch');
      const { rows: ships } = await db.query(`SELECT shipment_id FROM shipments WHERE order_id = $1 AND status IN ('planned', 'scheduled', 'loaded', 'out', 'arrived')`, [Number(req.params.id)]);
      for (const sh of ships) {
        try { await Dispatch.cancel(db, sh.shipment_id, userName(), 'Order cancelled'); } catch (err) { throw new OrderStatus.StatusError(`A shipment of this order already handed material over (${err.message}). Talk to the office before cancelling.`); }
      }
    }
    await db.query(`
      UPDATE orders SET status = $1::order_status,
             need_by = COALESCE($3::date, need_by),
             lost_reason = $5,
             -- The order date is the day the quote was approved.
             ordered_on = CASE WHEN status = 'quote' AND $1::order_status <> ALL ('{quote,cancelled}'::order_status[])
                               THEN current_date ELSE ordered_on END,
             approved_by = CASE WHEN status = 'quote' AND $1::order_status <> ALL ('{quote,cancelled}'::order_status[])
                                THEN $4 ELSE approved_by END,
             updated_by = $4,
             edit_version = edit_version + 1,
             -- Sent back to a quote to be redone: the customer answers it again. A portal quote
             -- keeps the customer's yes, so their manager can place it when the job is ready.
             customer_decision = CASE WHEN $1::order_status = 'quote' AND status <> 'quote' AND NOT from_portal THEN NULL ELSE customer_decision END,
             placed_in_portal = CASE WHEN $1::order_status = 'quote' THEN false ELSE placed_in_portal END,
             completed_at = CASE WHEN $1::order_status = 'completed' THEN COALESCE(completed_at, now()) ELSE completed_at END,
             ready_at = CASE WHEN $1::order_status = 'ready' THEN COALESCE(ready_at, now())
                             WHEN $1::order_status IN ('quote', 'confirmed', 'in_production') THEN NULL
                             ELSE ready_at END
      WHERE order_id = $2 AND status <> 'invoiced'`, [status, req.params.id, needBy, userName(), lostReason]);
    // Completed on the order page: recorded as handed over, the same as Picked up / Delivered, so
    // delivered counts and history stay right (decision 9).
    if (status === 'completed' && !['completed', 'invoiced'].includes(cur.status)) {
      const { rows: [f] } = await db.query('SELECT fulfillment FROM orders WHERE order_id = $1', [Number(req.params.id)]);
      const method = ['delivery', 'run_on_site'].includes(f.fulfillment) ? 'delivery' : 'pickup';
      await require('../dispatch').recordHandoff(db, Number(req.params.id), method, null, 'Marked Completed on the order page', userName());
    }
    // Boots, screws and other supplies come out of stock when the order is completed.
    await syncOrderSupplies(db, Number(req.params.id), userName());
    // A quote becoming an order: Rev 1, the frozen copy of what was ordered (Tyler 2026-12-22).
    if (cur.status === 'quote' && APPROVED.includes(status)) await Revisions.approvalRevision(db, Number(req.params.id), userName());
    // A cancelled order's waiting change goes with it.
    if (status === 'cancelled') {
      await db.query(`UPDATE change_orders SET status = 'withdrawn', closed_by = $2, closed_at = now(), close_note = 'Order cancelled'
        WHERE order_id = $1 AND status = 'open'`, [Number(req.params.id), userName()]);
    }
    // Coil: reserved when it's ordered, let go when it's cancelled or finished (Tyler 2026-12-22).
    await Reservations.sync(db, Number(req.params.id), userName(), cur.status === 'quote' && APPROVED.includes(status) ? 'Reserved when ordered' : null);
    // Work orders for each work center (Tyler 2026-12-22).
    await WorkOrders.sync(db, Number(req.params.id), userName());
    // The QuickBooks invoice is made when the order is Ready (Tyler 2026-11-16), and sent again
    // when it's completed so it has any changes and the order reads Invoiced. The job is saved
    // with the status change, so a restart or QuickBooks being down can't lose it (2026-12-22).
    if (status === 'ready' || status === 'completed') {
      await qbo.invoiceNeeded(db, Number(req.params.id), { reason: status === 'ready' ? 'Marked Ready' : 'Marked Completed', by: userName() });
    }
    if (status === 'cancelled' || status === 'quote') await require('../qbo-queue').cancelForOrder(db, Number(req.params.id), `Order ${status === 'quote' ? 'sent back to a quote' : 'cancelled'}`);
  });
  } catch (err) {
    if (err instanceof OrderStatus.StatusError) return res.redirect(`${back}?status_error=${encodeURIComponent(`Not changed: ${err.message}`)}`);
    if (!(err instanceof Controls.ControlsError)) throw err;
    return res.redirect(`${back}?status_error=${encodeURIComponent(`Not changed: ${err.message} ${can('credit')
      ? 'You can approve an exception under Credit and margin.' : 'An Admin or Manager can approve an exception.'}`)}#controls`);
  }
  if (status === 'ready' || status === 'completed') require('../qbo-queue').kick();
  if (status === 'ready' && cur.status !== 'ready') notices.orderReady(Number(req.params.id));
  res.redirect(back);
});

// ---------------------------------------------------------------------------
// Change orders (Tyler 2026-12-22): sign-offs and approval. Approving is for Admins and
// Managers (Sales can approve quotes, but not changes to orders).
// ---------------------------------------------------------------------------
const canApproveChange = () => ['admin', 'manager'].includes(currentUser()?.role);
const coRoute = (action) => async (req, res) => {
  const id = Number(req.params.id);
  const coId = Number(req.params.co);
  const back = (q = '') => res.redirect(`/orders/${id}${q}#change-order`);
  try {
    const out = await action(id, coId, req.body || {});
    back(out ? `?note=${encodeURIComponent(out)}` : '');
  } catch (err) {
    const msg = dbMessage(err);
    if (!msg) throw err;
    back(`?status_error=${encodeURIComponent(msg)}`);
  }
};
router.post('/:id(\\d+)/change-orders/:co(\\d+)/ack', need('production', 'status'), coRoute(async (id, coId, b) => {
  const dispositions = Object.fromEntries(Object.entries(b).filter(([k]) => k.startsWith('disp_')).map(([k, v]) => [k.slice(5), v]));
  await ChangeOrders.acknowledge(id, coId, { who: userName(), note: String(b.note || '').trim().slice(0, 500), dispositions });
  return 'Shop sign-off saved.';
}));
router.post('/:id(\\d+)/change-orders/:co(\\d+)/customer-ok', need('quotes', 'approve', 'status'), coRoute(async (id, coId, b) => {
  await ChangeOrders.customerOk(id, coId, {
    by: String(b.by || '').trim().slice(0, 200), method: b.method, note: String(b.note || '').trim().slice(0, 500), recordedBy: userName(),
  });
  return 'Customer OK saved.';
}));
router.post('/:id(\\d+)/change-orders/:co(\\d+)/approve', coRoute(async (id, coId) => {
  if (!canApproveChange()) throw new UserError('Only an Admin or Manager can approve a change to an order.');
  const rev = await ChangeOrders.approve(id, coId, userName());
  // QuickBooks gets the approved order (once it has an invoice), never a change still waiting.
  qbo.orderCompleted(id);
  return `Change approved. The order is Rev ${rev} now.`;
}));
router.post('/:id(\\d+)/change-orders/:co(\\d+)/close', need('quotes', 'status'), coRoute(async (id, coId, b) => {
  const status = b.status === 'rejected' ? 'rejected' : 'withdrawn';
  if (status === 'rejected' && !canApproveChange()) throw new UserError('Only an Admin or Manager can reject a change.');
  await ChangeOrders.close(id, coId, { who: userName(), status, note: String(b.note || '').trim().slice(0, 500) });
  return status === 'rejected' ? 'Change rejected. The order stays as it was.' : 'Change withdrawn. The order stays as it was.';
}));

// Revisions, closed change orders and small edits, at the bottom of the order page.
async function historySection(o) {
  if (!o.current_rev) return '';
  const revs = await Revisions.list(o.order_id);
  const { rows: cos } = await query("SELECT * FROM change_orders WHERE order_id = $1 AND status <> 'open' ORDER BY co_no DESC", [o.order_id]);
  const { rows: edits } = await query('SELECT * FROM order_edits WHERE order_id = $1 ORDER BY edit_id DESC LIMIT 50', [o.order_id]);
  const at = (d) => new Date(d).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' });
  const prices = can('prices');
  const coLines = new Map();
  for (const co of cos) coLines.set(co.change_order_id, await ChangeOrders.viewLines(co));
  return html`<details class="no-print history" id="revisions">
    <summary><h2 class="inline-h">Revisions &amp; changes <span class="muted small">(Rev ${o.current_rev})</span></h2></summary>
    <table class="list"><thead><tr><th>Rev</th><th>Made</th><th>Why</th><th>Authorized by</th>${prices ? html`<th class="num">Total</th>` : ''}</tr></thead>
      <tbody>${revs.slice().reverse().map((r) => html`<tr><td><a href="/orders/${o.order_id}/revisions/${r.rev_no}">Rev ${r.rev_no}</a></td>
        <td>${at(r.created_at)}${r.created_by ? ` · ${r.created_by}` : ''}</td>
        <td>${{ approval: 'Ordered', change: 'Change order', correction: 'Correction', backfill: 'Recorded when revisions started' }[r.kind]}${
          r.change_order_id ? html` (CO-${(cos.find((c) => c.change_order_id === r.change_order_id) || {}).co_no || '?'}): ${r.authorization_note || ''}` : ''}</td>
        <td>${r.authorized_by || ''}${r.authorization_method ? html` <span class="muted small">${r.authorization_method}</span>` : ''}</td>
        ${prices ? html`<td class="num">${money(r.grand_total)}</td>` : ''}</tr>`)}</tbody></table>
    ${cos.map((co) => ChangeOrders.staffBox(o, co, coLines.get(co.change_order_id), { prices }))}
    ${edits.length ? html`<h3>Small edits</h3><table class="list"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Was</th><th>Now</th></tr></thead>
      <tbody>${edits.filter((e) => prices || !Revisions.MONEY.has(e.field)).map((e) => html`<tr><td>${at(e.edited_at)}</td><td>${e.edited_by}</td>
        <td>${e.field_label}</td><td>${e.previous}</td><td>${e.revised}</td></tr>`)}</tbody></table>` : ''}
  </details>`;
}

// A revision as it was frozen, and what changed from the one before.
router.get('/:id(\\d+)/revisions/:rev(\\d+)', async (req, res) => {
  const id = Number(req.params.id);
  const r = await Revisions.get(id, Number(req.params.rev));
  if (!r) return res.status(404).send('Revision not found');
  const prev = r.rev_no > 1 ? await Revisions.get(id, r.rev_no - 1) : null;
  const s = r.snapshot;
  const prices = can('prices');
  const d = prev ? Revisions.diff(prev.snapshot, s) : null;
  const o = s.order;
  res.send(layout({
    title: `${o.order_number} Rev ${r.rev_no}`, active: '/orders',
    body: html`
    <div class="page-head"><h1>${o.order_number} · Rev ${r.rev_no}</h1>
      <div class="actions"><a class="btn" href="/orders/${id}">Back to the order</a>
        ${prev ? html`<a class="btn" href="/orders/${id}/revisions/${r.rev_no - 1}">Rev ${r.rev_no - 1}</a>` : ''}
        ${(await Revisions.get(id, r.rev_no + 1)) ? html`<a class="btn" href="/orders/${id}/revisions/${r.rev_no + 1}">Rev ${r.rev_no + 1}</a>` : ''}
        <button class="btn" onclick="window.print()">Print</button></div></div>
    <p class="notice">Frozen copy, ${new Date(r.created_at).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' })}:
      ${{ approval: 'when the quote became an order', change: 'after a change order was approved', correction: 'after a correction was approved', backfill: 'recorded when revisions started (how the order was that day, not the copy from the day it was approved)' }[r.kind]}.
      ${r.authorized_by ? html`<br>Authorized by <strong>${r.authorized_by}</strong>${r.authorization_method ? ` (${r.authorization_method})` : ''}.` : ''}
      ${r.authorization_note ? html`<br>${r.authorization_note}` : ''}</p>
    ${s.authorization && s.authorization.customer_decided_by ? html`<p class="muted small">Original customer authorization: ${s.authorization.customer_decided_by}${
      s.authorization.placed_in_portal ? ' (placed in the portal)' : ''}${s.authorization.ordered_on ? `, ordered ${date(s.authorization.ordered_on)}` : ''}.</p>` : ''}
    ${d ? html`<h2>Changes from Rev ${r.rev_no - 1}</h2>${ChangeOrders.changeTable(d.changes.map((c) => ({ ...c, cut_state: null })), { prices, shop: false })}` : ''}
    <h2>What was ordered</h2>
    <dl class="sheet-fields">
      <dt>Customer</dt><dd>${o.customer_name}</dd><dt>Job name</dt><dd>${o.job_name}</dd><dt>PO #</dt><dd>${o.po_number}</dd>
      <dt>Need by</dt><dd>${date(o.need_by)}</dd><dt>${fulfillLabel(o.fulfillment)}</dt><dd>${o.job_address_text}</dd>
    </dl>
    <table class="list"><thead><tr><th>Line</th><th>Section</th><th class="num">Qty</th><th>Length</th><th>Item</th><th>Color</th><th>Width</th><th>Specs</th>
      ${prices ? html`<th class="num">Price</th><th class="num">Amount</th>` : ''}</tr></thead>
      <tbody>${s.lines.map((l) => html`<tr><td>${l.line_no}</td><td>${l.section}</td><td class="num">${num(l.pieces)}</td><td>${l.length}</td>
        <td>${l.product}${l.description ? html`<div class="muted small">${l.description}</div>` : ''}</td><td>${l.color}</td>
        <td>${l.width_in ? `${num(l.width_in, 3)}"` : ''}</td><td>${[l.pitch && `Pitch ${l.pitch}`, l.dims, l.rib].filter(Boolean).join(' · ')}</td>
        ${prices ? html`<td class="num">${money(l.unit_price)}</td><td class="num">${money(l.line_total)}</td>` : ''}</tr>`)}</tbody></table>
    ${prices ? html`<table class="totals"><tr><th>Materials</th><td>${money(s.totals.lines_subtotal)}</td></tr>
      ${Number(o.delivery_charge) ? html`<tr><th>Delivery</th><td>${money(o.delivery_charge)}</td></tr>` : ''}
      ${Number(o.setup_charge) ? html`<tr><th>Machine setup</th><td>${money(o.setup_charge)}</td></tr>` : ''}
      ${Number(o.discount_amount) ? html`<tr><th>Discount</th><td>−${money(o.discount_amount)}</td></tr>` : ''}
      <tr><th>Tax</th><td>${money(s.totals.tax_amount)}</td></tr><tr><th>Total</th><td>${money(s.totals.grand_total)}</td></tr></table>` : ''}
    <h2>Drawings</h2>
    ${s.attachments.length ? html`<ul>${s.attachments.map((a) => html`<li><a href="/orders/${id}/attachments/${a.attachment_id}" target="_blank" rel="noopener">${a.filename}</a>
      <span class="muted small">${a.order_item_id ? `line ${(s.lines.find((l) => l.order_item_id === a.order_item_id) || {}).line_no || '?'}` : 'whole order'} · fingerprint ${String(a.sha256 || '').slice(0, 12)}</span></li>`)}</ul>`
    : html`<p class="muted">None.</p>`}`,
  }));
});

// Correcting a completed order: open it for one edit (with a reason), Save updates the
// QuickBooks invoice and locks it again. It doesn't go back through the shop (Tyler 2026-11-30).
function correctionBox(o, correcting, corrections, openCo = null) {
  const history = corrections.length ? html`<p class="muted small no-print">Corrected: ${corrections.map((c) =>
    `${new Date(c.saved_at).toLocaleDateString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium' })} by ${c.started_by || 'someone'} (${c.reason})`
    + (c.total_before != null && c.total_after != null && can('prices') && Number(c.total_before) !== Number(c.total_after)
      ? `, total ${money(c.total_before)} to ${money(c.total_after)}` : '')).join('; ')}</p>` : '';
  if (!CORRECTABLE.includes(o.status) || !require('../auth').canCorrect() || openCo) return history;
  if (correcting) {
    return html`<div class="alert no-print"><strong>Being corrected.</strong> Edit the order, fix the lines, and Save. Saving makes a correction
      change order; once an Admin or Manager approves it, the order and ${o.qbo_invoice_id ? 'the QuickBooks invoice' : 'its QuickBooks invoice (once it has one)'} change.
      <a class="btn small primary" href="/orders/${o.order_id}/edit">Edit order</a>
      <form method="post" action="/orders/${o.order_id}/correct/cancel" class="inline"><button class="btn small">Stop without changes</button></form></div>${history}`;
  }
  return html`<details class="no-print correct-order"><summary class="btn small">Correct this order…</summary>
    <form method="post" action="/orders/${o.order_id}/correct" class="row" style="margin:.5rem 0">
      <label>What was wrong *<input name="reason" required maxlength="300" placeholder="e.g. 3 panels were 12' 4&quot;, not 12' 6&quot;"></label>
      <button class="btn primary">Open to correct</button>
    </form>
    <p class="muted small">For a completed order with wrong measurements or quantities. It stays completed and doesn't go back to the shop;
      the QuickBooks invoice gets the changes when the correction is approved.</p></details>${history}`;
}

router.post('/:id(\\d+)/correct', need('status'), async (req, res) => {
  const id = Number(req.params.id);
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  const back = `/orders/${id}`;
  if (!require('../auth').canCorrect()) return res.redirect(`${back}?status_error=${encodeURIComponent('Only an Admin or Manager can correct a finished order.')}`);
  if (!reason) return res.redirect(`${back}?status_error=${encodeURIComponent('Say what was wrong, so the order keeps a record of the correction.')}`);
  const { rowCount } = await query(`UPDATE orders SET correcting = true, updated_by = $2
    WHERE order_id = $1 AND status = ANY($3::order_status[]) AND NOT correcting`, [id, userName(), CORRECTABLE]);
  if (rowCount) {
    await query(`INSERT INTO order_corrections (order_id, reason, started_by, total_before)
      SELECT $1, $2, $3, grand_total FROM v_order_totals WHERE order_id = $1`, [id, reason, userName()]);
  }
  res.redirect(`${back}/edit`);
});

router.post('/:id(\\d+)/correct/cancel', need('status'), async (req, res) => {
  const id = Number(req.params.id);
  await query('UPDATE orders SET correcting = false WHERE order_id = $1', [id]);
  await query('DELETE FROM order_corrections WHERE order_id = $1 AND saved_at IS NULL', [id]);
  res.redirect(`/orders/${id}`);
});

// Material ordered for the order (Tyler 2026-11-30): add one, or remove a mistake.
router.post('/:id(\\d+)/material', need('quotes', 'status', 'inventory'), async (req, res) => {
  const id = Number(req.params.id);
  const t = (v, n) => String(v || '').trim().slice(0, n);
  const b = req.body;
  const back = (q = '') => res.redirect(`/orders/${id}${q}#material`);
  const { rows: [o] } = await query('SELECT status FROM orders WHERE order_id = $1', [id]);
  if (!o) return res.status(404).send('Order not found');
  if (!MaterialOrders.SHOWN.includes(o.status)) return back(`?status_error=${encodeURIComponent('Material is recorded once the quote is ordered.')}`);
  const on = /^\d{4}-\d{2}-\d{2}$/.test(b.ordered_on || '') ? b.ordered_on : null;
  if (!on || !t(b.supplier, 200) || !t(b.ordered_by, 200)) {
    return back(`?status_error=${encodeURIComponent('Enter the date, where it was ordered from, and who ordered it.')}`);
  }
  await query(`INSERT INTO order_material_orders (order_id, ordered_on, supplier, ordered_by, note, created_by)
    VALUES ($1, $2, $3, $4, $5, $6)`, [id, on, t(b.supplier, 200), t(b.ordered_by, 200), t(b.note, 300) || null, userName()]);
  back();
});

router.post('/:id(\\d+)/material/:mid(\\d+)/delete', need('quotes', 'status', 'inventory'), async (req, res) => {
  await query('DELETE FROM order_material_orders WHERE order_id = $1 AND material_order_id = $2', [req.params.id, req.params.mid]);
  res.redirect(`/orders/${req.params.id}#material`);
});

// What the customer said in the portal, and whether they can see this quote there.
const { DECLINE_REASONS } = require('./portal-shared');
function portalNote(o) {
  if (!o.customer_portal && !o.customer_decision && !o.from_portal) return '';
  const when = o.customer_decided_at && new Date(o.customer_decided_at).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' });
  const toggle = o.customer_portal && can('quotes') && o.status !== 'invoiced' ? html`
    <form method="post" action="/orders/${o.order_id}/portal" class="inline">
      <input type="hidden" name="hidden" value="${o.portal_hidden ? '0' : '1'}">
      <button class="btn small">${o.portal_hidden ? 'Show in customer portal' : 'Hide from customer portal'}</button></form>` : '';
  const quote = o.status === 'quote';
  const confirmBox = quote && o.from_portal && !o.hpcm_confirmed_at && o.valid_until && dateStr(o.valid_until) >= todayStr()
    ? html`<div class="alert no-print"><strong>Waiting on you:</strong> ${o.customer_decided_by || 'the customer'} sent this quote from the portal.
        Check it (edit and Save if anything needs changing), then mark it checked. That only says the quote is accurate for their estimate; it stays a quote until a manager or admin at the customer places the order.
        ${can('quotes') || can('approve') ? html`<form method="post" action="/orders/${o.order_id}/hpcm-confirm" class="inline">
          <button class="btn small primary">Mark quote checked</button></form>` : ''}</div>` : '';
  const placed = o.placed_in_portal && o.status !== 'quote'
    ? html`<div class="notice no-print"><strong>Ordered by the customer in the portal:</strong> ${o.approved_by}${o.ordered_on ? `, ${date(o.ordered_on)}` : ''}.
        ${o.customer_decision_note ? html`<br>“${o.customer_decision_note}”` : ''}</div>` : '';
  const said = placed || (o.customer_decision === 'approved'
    ? html`<div class="notice no-print"><strong>${o.from_portal ? 'Sent by the customer' : 'Customer accepted this quote'}</strong> in the portal: ${o.customer_decided_by}, ${when}.
        ${o.customer_decision_note ? html`<br>“${o.customer_decision_note}”` : ''}
        ${quote && (!o.from_portal || o.hpcm_confirmed_at) ? html`<br>Checked by HPCM${o.hpcm_confirmed_by ? ` (${o.hpcm_confirmed_by})` : ''}. <strong>Still a quote, not an order.</strong>
          A manager or admin at the customer places the order in the portal when their job is ready. Only change the status to Ordered yourself if they tell you to go ahead.` : ''}</div>`
    : o.customer_decision === 'declined'
      ? html`<div class="alert no-print"><strong>Customer declined this quote</strong> in the portal: ${o.customer_decided_by}, ${when}
        (${DECLINE_REASONS[o.customer_decline_reason] || 'no reason'}).${o.customer_decision_note ? html`<br>“${o.customer_decision_note}”` : ''}
        <br>Edit it and they can answer again, or cancel it.</div>` : '');
  return html`${confirmBox}${said}${toggle ? html`<p class="no-print muted small">${o.portal_hidden ? 'Hidden from the customer portal.' : 'The customer can see this in the portal.'} ${toggle}</p>` : ''}`;
}

router.post('/:id(\\d+)/portal', need('quotes'), async (req, res) => {
  await query('UPDATE orders SET portal_hidden = $2 WHERE order_id = $1', [req.params.id, req.body.hidden === '1']);
  res.redirect(`/orders/${req.params.id}`);
});

// Which statuses this person may move an order to from `from`.
//   Approving a quote: "approve". Moving an approved order along the shop steps:
//   "production". Anything else (cancel, reopen, back to quote): "status".
const SHOP_STEPS = ['in_production', 'ready', 'completed'];
// Once a quote is an order it doesn't go back to being a quote: it changes through a change
// order, or is cancelled (Tyler 2026-12-22). A cancelled quote that was never ordered can reopen.
function allowedStatuses(from, o = {}) {
  return SETTABLE.filter((to) => {
    if (to === from) return false;
    if (to === 'quote' && from !== 'quote' && (from !== 'cancelled' || o.current_rev || o.ordered_on)) return false;
    if (can('status')) return true;
    if (from === 'quote') return APPROVED.includes(to) && can('approve');
    return APPROVED.includes(from) && SHOP_STEPS.includes(to) && can('production');
  });
}

// 17.125 -> "17-1/8"
const inches = (x) => {
  const whole = Math.floor(x + 1e-9);
  let n = Math.round((x - whole) * 16);
  if (n === 16) return String(whole + 1);
  if (!n) return String(whole);
  let d = 16;
  while (n % 2 === 0) { n /= 2; d /= 2; }
  return `${whole}-${n}/${d}`;
};

// Width shown on a line: panel coverage, custom trim girth, or sized trim width.
const sizeCol = (i, { shop = true } = {}) => {
  if (i.pricing_unit === 'sqft' && i.width_in) {
    // Board & Batten: the coil it takes, and the BB750 guide rod note under 11-3/8" (Tyler 2026-11-24).
    const coil = Number(i.coil_extra) > 0 ? Number(i.width_in) + Number(i.coil_extra) : null;
    return `${num(i.width_in, 3)}" ${i.category === 'custom_trim' ? 'girth' : 'cov.'}${shop && coil ? ` (${inches(coil)}" coil)` : ''}${
      shop && coil && Number(i.width_in) < 11.375 ? ' · remove left guide rod' : ''}`;
  }
  if (i.pricing_unit === 'each' && i.width_in) {
    return `${num(i.width_in, 3)}" flat${shop && i.product_flat_extra ? ` (${num(i.width_in - i.product_flat_extra, 3)}" finished)` : ''}`;
  }
  return '';
};

// Flat strip of coil one piece takes: panels use the product's girth (if any);
// trim uses the line's (flat) width, or the product's standard flat width.
const lineGirth = (i) => (i.category === 'panel' ? i.product_girth_in
  : i.width_in != null ? i.width_in : i.product_girth_in);

// Subtotal, tax and total rows shared by the cut sheet and the customer copy.
const totalsRows = (o) => html`
  <tr><th>Subtotal</th><td>${money(o.pre_tax_total)}</td></tr>
  <tr><th>${o.tax_exempt_effective ? 'Sales tax (exempt)' : `Sales tax (${num(o.tax_rate, 3)}%)`}</th>
    <td>${money(o.tax_amount)}</td></tr>
  <tr class="grand"><th>Total</th><td>${money(o.grand_total)}</td></tr>
  ${require('../balance').balanceRows(o).map(([k, v]) => html`<tr><th>${k}</th><td>${v < 0 ? `−${money(-v)}` : money(v)}</td></tr>`)}`;

// The customer's copy of a quote or order. The portal can hide line prices
// (linePrices) or the order totals (totals) per customer.
// Line drawings show under their line; the portal shows only the customer's own (fileUrl/fileOk).
function customerSheet(o, { linePrices = true, totals = true,
  fileUrl = (a) => `/orders/${o.order_id}/attachments/${a.attachment_id}`, fileOk = () => true } = {}) {
  const isQuote = o.status === 'quote';
  const docName = isQuote ? 'Quote' : 'Order';
  const quoteDate = isQuote ? o.quoted_on : o.ordered_on;
  const sections = o.sections.filter((sec) => sec.items.length);
  return html`
    <section class="sheet customer-doc">
      <div class="sheet-head">
        <div class="sheet-brand"><img src="/logo.svg" alt="High Plains Custom Metal">
          805 E Fox Farm Rd Unit B · Cheyenne, WY 82007 · (307) 331-6449</div>
        <div class="sheet-no"><div class="doc-title">${docName.toUpperCase()} ${o.order_number}</div>
          ${o.status !== 'quote' && o.current_rev ? html`<div class="rev-no">Rev ${o.current_rev}</div>` : ''}${date(quoteDate)}</div>
      </div>
      <dl class="sheet-fields">
        <dt>Customer</dt><dd>${o.customer_name}</dd>
        <dt>Job name</dt><dd>${o.job_name}</dd>
        <dt>Project / PO #</dt><dd>${o.po_number}</dd>
        ${o.sales_rep ? html`<dt>Sales rep</dt><dd>${o.sales_rep}</dd>` : ''}
        <dt>${isQuote ? 'Valid until' : 'Need by'}</dt><dd>${date(isQuote ? o.valid_until : o.need_by)}</dd>
        <dt>Job address</dt><dd>${o.job_address_text}</dd>
        <dt>${fulfillLabel(o.fulfillment)}</dt><dd>${({ delivery: 'Delivered', run_on_site: 'Panels run on site' }[o.fulfillment] || 'Customer pickup')}</dd>
      </dl>
      ${sections.map((sec) => html`
      <h3 class="area">${sec.is_auto ? (sec.label || 'Screws') : html`${AREA_LABEL[sec.area] || sec.area}${sec.label ? ` · ${sec.label}` : ''}`}</h3>
      <table class="lines">
        <thead><tr><th class="num">Qty</th><th>Length</th><th>Item</th><th>Color</th><th>Size</th>
          ${linePrices ? html`<th class="num">Price each</th><th class="num">Amount</th>` : ''}</tr></thead>
        <tbody>${sec.items.map((i) => html`
          <tr><td class="num">${num(i.pieces)}</td><td>${i.length_display}</td>
          <td>${i.product_name}${i.rib ? ` (${ribText(i)})` : ''}${i.pitch ? ` (pitch ${i.pitch})` : ''}${i.dims ? ` (${i.dims})` : ''}${i.description ? html`<div class="muted small">${i.description}</div>` : ''}</td>
          <td>${i.customer_color}</td><td>${sizeCol(i, { shop: false })}</td>
          ${linePrices ? html`<td class="num">${money(i.pieces ? i.line_total / i.pieces : i.line_total)}</td>
          <td class="num">${money(i.line_total)}</td>` : ''}</tr>
          ${lineDrawingRow((i.attachments || []).filter(fileOk), { cols: linePrices ? 7 : 5, url: fileUrl })}`)}</tbody>
      </table>`)}
      <div class="sheet-foot">
        <div>
          ${o.customer_memo ? html`<p><strong>Notes:</strong> ${o.customer_memo}</p>` : ''}
          ${isQuote ? html`<p class="muted small">Prices are good until ${date(o.valid_until)}. Lengths and quantities are
            cut exactly as listed, so please check them before approving.</p>` : ''}
        </div>
        ${totals ? html`<table class="totals">
          <tr><th>Materials</th><td>${money(o.lines_subtotal)}</td></tr>
          ${o.delivery_charge ? html`<tr><th>Delivery</th><td>${money(o.delivery_charge)}</td></tr>` : ''}
          ${Number(o.setup_charge) ? html`<tr><th>Machine setup</th><td>${money(o.setup_charge)}</td></tr>` : ''}
          ${o.discount_amount ? html`<tr><th>${discountLabel(o)}</th><td>−${money(o.discount_amount)}</td></tr>` : ''}
          ${totalsRows(o)}
        </table>` : ''}
      </div>
    </section>`;
}

// What the customer sees: one price per piece (the line amount over the pieces),
// no billing units, no coil supplier. Print it, or save it as a PDF to email.
// The email that goes with a quote or order. `sender` signs it.
function emailText(o, sender) {
  const isQuote = o.status === 'quote';
  const docName = isQuote ? 'Quote' : 'Order';
  return {
    subject: `${docName} ${o.order_number} from High Plains Custom Metal`,
    body: [
      'Hello,', '',
      `Attached is ${docName.toLowerCase()} ${o.order_number}${o.job_name ? ` for ${o.job_name}` : ''}.`,
      `Total: ${money(o.grand_total)}${o.tax_amount ? ' including sales tax' : ''}.`,
      ...(isQuote ? [`Prices are good for two weeks, until ${date(o.valid_until)}.`] : []),
      '', 'Thank you,', sender, 'High Plains Custom Metal', '(307) 331-6449',
    ].join('\n'),
  };
}
const sheetArea = (sec) => (sec.is_auto ? (sec.label || 'Screws') : `${AREA_LABEL[sec.area] || sec.area}${sec.label ? ` · ${sec.label}` : ''}`);
// The line drawings go in too, under their lines (Tyler 2026-11-12).
const pdfFor = async (o) => {
  const { rows } = await query(`SELECT attachment_id, content_type, data FROM order_attachments
    WHERE order_id = $1 AND order_item_id IS NOT NULL AND NOT is_proof`, [o.order_id]);
  return quotePdf(o, { sizeCol, areaLabel: sheetArea, files: await drawingFiles(rows) });
};

// What the customer sees: one price per piece (the line amount over the pieces),
// no billing units, no coil supplier. The CRM emails it with the PDF attached
// (Tyler 2026-11-09), or it can be printed or downloaded.
router.get('/:id(\\d+)/customer', need('prices'), async (req, res) => {
  const o = await loadOrder(req.params.id);
  if (!o) return res.status(404).send('Order not found');
  const isQuote = o.status === 'quote';
  const docName = isQuote ? 'Quote' : 'Order';
  const email = o.contact_email || o.customer_email;
  const { subject, body } = emailText(o, req.user.full_name);
  const asMe = await mail.sendsAs(req.user.email);
  const { rows: sentLog } = await query(`SELECT sent_at, to_address, ok, error FROM email_log
    WHERE order_id = $1 AND kind = 'quote' ORDER BY sent_at DESC LIMIT 5`, [o.order_id]);
  const when = (t) => new Date(t).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' });
  // Without email set up: Gmail's compose page, filled in; the PDF is attached by hand.
  const gmail = `https://mail.google.com/mail/?${new URLSearchParams({
    authuser: req.user.email, view: 'cm', fs: '1', to: email || '', su: subject, body })}`;
  res.send(layout({
    title: `${docName} ${o.order_number} (customer)`, active: '/orders',
    body: html`
    <div class="page-head no-print">
      <h1>Customer ${docName.toLowerCase()} ${o.order_number}</h1>
      <div class="actions">
        <a class="btn" href="/orders/${o.order_id}">Back</a>
        <a class="btn" href="/orders/${o.order_id}/customer.pdf">Download PDF</a>
        <button class="btn" onclick="window.print()">Print</button>
      </div>
    </div>
    ${req.query.emailed ? html`<div class="notice no-print">Sent to ${req.query.emailed} with the PDF attached.</div>` : ''}
    ${req.query.error ? html`<div class="alert no-print">${req.query.error}</div>` : ''}
    ${mail.configured() ? html`
    <details class="card no-print email-quote" ${req.query.emailed ? '' : 'open'}>
      <summary><strong>Email this ${docName.toLowerCase()}</strong> <span class="muted small">(the PDF is attached for you)</span></summary>
      <form method="post" action="/orders/${o.order_id}/email" class="form-grid" style="margin-top:.8rem">
        <label>To *<input name="to" required value="${email || ''}" placeholder="customer@example.com, another@example.com"></label>
        <label>Copy to<input name="cc" value="" placeholder="optional"></label>
        <label class="span2">Subject<input name="subject" value="${subject}"></label>
        <label class="span2">Message<textarea name="body" rows="9">${body}</textarea></label>
        <div class="span2 actions"><button class="btn primary">Send with PDF</button>
          <span class="muted small">${asMe ? `Goes from your email (${req.user.email}).` : `Goes from the CRM's email; replies come to you (${req.user.email}).`}</span></div>
      </form>
    </details>
    ${sentLog.length ? html`<p class="muted small no-print">Emailed: ${sentLog.map((l) => `${when(l.sent_at)} to ${l.to_address}${l.ok ? '' : ' (failed)'}`).join(' · ')}</p>` : ''}`
    : html`<p class="muted small no-print">To email it: click <strong>Download PDF</strong>, then
      <a href="${gmail}" target="_blank" rel="noopener">open Gmail</a> with the message filled in and attach the PDF.</p>`}
    ${customerSheet(o)}`,
    scripts: ['/vendor/pdfjs/pdf.min.js', '/line-pdfs.js'],
  }));
});

router.get('/:id(\\d+)/customer.pdf', need('prices'), async (req, res) => {
  const o = await loadOrder(req.params.id);
  if (!o) return res.status(404).send('Order not found');
  const pdf = await pdfFor(o);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `inline; filename="${o.order_number}.pdf"`);
  res.send(pdf);
});

const emailList = (v) => String(v || '').split(/[,;\s]+/).map((e) => e.trim()).filter(Boolean);
router.post('/:id(\\d+)/email', need('prices'), async (req, res) => {
  const o = await loadOrder(req.params.id);
  if (!o) return res.status(404).send('Order not found');
  const back = (q) => res.redirect(`/orders/${o.order_id}/customer?${q}`);
  const to = emailList(req.body.to);
  const cc = emailList(req.body.cc);
  const bad = [...to, ...cc].find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
  if (!to.length || bad) return back(`error=${encodeURIComponent(bad ? `${bad} isn't an email address.` : 'Enter who to send it to.')}`);
  const def = emailText(o, req.user.full_name);
  const ok = await mail.send({
    to, cc: cc.length ? cc : undefined, replyTo: req.user.email, asUser: { name: req.user.full_name, email: req.user.email },
    subject: String(req.body.subject || '').trim() || def.subject,
    text: String(req.body.body || '').trim() || def.body,
    signature: false, kind: 'quote', orderId: o.order_id,
    attachments: [{ filename: `${o.order_number}.pdf`, content: await pdfFor(o), contentType: 'application/pdf' }],
  });
  if (!ok) return back(`error=${encodeURIComponent('The email didn\'t go out. Check Admin > Email for the reason, or download the PDF and send it yourself.')}`);
  back(`emailed=${encodeURIComponent(to.join(', '))}`);
});

router.get('/:id(\\d+)', async (req, res) => {
  const o = await loadOrder(req.params.id);
  if (!o) return res.status(404).send('Order not found');
  // Opening the page changes nothing (finding 27): QuickBooks paid status comes from the
  // background check or the "Check QuickBooks now" button; Rev 1, work orders and reservations
  // for older orders from the one-time maintenance jobs.
  // A change waiting for approval, and the lines it holds back from the shop (worked out, not saved).
  const openCo = await ChangeOrders.openFor(o.order_id);
  if (openCo) await ChangeOrders.refresh({ query }, openCo, { write: false });
  const coLines = openCo ? await ChangeOrders.viewLines(openCo) : [];
  o.held = new Set(coLines.filter((l) => l.spec && l.order_item_id).map((l) => Number(l.order_item_id)));
  o.open_co = openCo;
  const heldNos = o.sections.flatMap((s) => s.items).filter((i) => o.held.has(Number(i.order_item_id))).map((i) => i.line_no);
  const correcting = o.correcting && CORRECTABLE.includes(o.status);
  const editable = EDITABLE.includes(o.status) || correcting;
  const { rows: corrections } = await query(`SELECT * FROM order_corrections WHERE order_id = $1 AND saved_at IS NOT NULL
    ORDER BY correction_id`, [o.order_id]);
  // A customer's portal quote stops waiting once someone in the office opens it.
  if ((o.from_portal || o.placed_in_portal) && !o.staff_seen_at && (can('quotes') || can('approve'))) {
    await query('UPDATE orders SET staff_seen_at = now() WHERE order_id = $1', [o.order_id]);
  }

  // Linear feet of coil each line takes (public/coil-need.js, Tyler 2026-12-22).
  const coilLine = (i) => ({ category: i.category, pieces: i.pieces, length_in: i.length_in ?? i.per_length_in ?? i.product_std_length, width_in: i.width_in,
    girth: i.product_girth_in, coil_extra: i.coil_extra, coil_width: i.coil_width, gauge: i.gauge, color_id: i.color_id });
  const sectionTotals = (items) => {
    // Panels sold by the foot add their covered sq ft too (36" Tuff Rib/PBR/R: 3 sq ft a foot).
    const sq = items.reduce((a, i) => a + (i.pricing_unit === 'sqft' ? Number(i.billable_qty)
      : i.pricing_unit === 'lf' && i.category === 'panel' && Number(i.coverage) > 0 ? (Number(i.billable_qty) * Number(i.coverage)) / 12 : 0), 0);
    const lf = items.filter((i) => i.pricing_unit === 'lf').reduce((a, i) => a + i.billable_qty, 0);
    const coil = items.reduce((a, i) => a + ((CoilNeed.lineCoil(coilLine(i)) || {}).lf || 0), 0);
    return [sq ? `${num(sq)} sq ft` : '', lf ? `${num(lf)} LF` : '', coil ? `${num(Math.round(coil * 10) / 10)}' of coil` : '']
      .filter(Boolean).join(' · ');
  };
  const allItems = o.sections.flatMap((s) => s.items);
  const coilRows = CoilNeed.totals(allItems.map(coilLine));
  const coilName = (id) => (allItems.find((i) => i.color_id === id) || {}).coil_color || 'Color';
  const coilNeeded = coilRows.length ? html`
      <h3 class="area">Coil needed</h3>
      <table class="lines coil-need">
        <thead><tr><th>Color</th><th>Gauge</th><th>Coil width</th><th class="num">Linear feet</th></tr></thead>
        <tbody>${coilRows.map((t) => html`<tr><td>${coilName(t.color_id)}</td><td>${t.gauge ? `${t.gauge} ga` : ''}</td>
          <td>${t.width ? `${CoilNeed.inches(t.width)}"` : html`<span class="muted">not set</span>`}</td>
          <td class="num">${num(t.lf)}'</td></tr>`)}</tbody>
      </table>` : '';
  const nextStatuses = allowedStatuses(o.status, o);
  const prices = can('prices');
  // Each-priced pieces cut to a length are billed in standard lengths: "7.2 × 10'".
  // Sized trim adds the standard width: "18.46 × 13" × 10'".
  const billed = (i) => {
    if (i.is_rental) return `${num(i.billable_qty)} day${Number(i.billable_qty) === 1 ? '' : 's'}`;
    if (i.pricing_unit !== 'each') return `${num(i.billable_qty)} ${UNIT_LABEL[i.pricing_unit]}`;
    const parts = [i.per_width_in && i.width_in ? `${num(i.per_width_in, 3)}"` : '',
      i.per_length_in && (i.length_in || (i.per_width_in && i.width_in)) ? `${num(i.per_length_in / 12)}'` : ''].filter(Boolean);
    return parts.length ? `${num(i.billable_qty)} × ${parts.join(' × ')}` : `${num(i.billable_qty)} ${UNIT_LABEL.each}`;
  };
  const production = await productionSection(o, req);
  const material = await materialSection(o, req);
  const rentals = await rentalsSection(o, req);
  const docName = o.status === 'quote' ? 'Quote' : 'Order';

  res.send(layout({
    title: `Order ${o.order_number}`, active: '/orders',
    body: html`
    <div class="page-head no-print">
      <h1>${docName} ${o.order_number} ${statusBadge(o.status, o.invoice_paid_at)}${MATERIAL_BADGE[o.material_status] && Reservations.ACTIVE.includes(o.status) ? html` <a href="#coil-reserved" class="badge ${MATERIAL_BADGE[o.material_status][1]}">${MATERIAL_BADGE[o.material_status][0]}</a>` : ''}${o.lost_reason ? html` <span class="muted small">Lost: ${LOST_REASONS[o.lost_reason]}</span>` : ''}</h1>
      <div class="actions">
        ${editable && can('quotes') ? html`<a class="btn primary" href="/orders/${o.order_id}/edit">Edit ${docName.toLowerCase()}</a>` : ''}
        ${prices ? html`<a class="btn" href="/orders/${o.order_id}/customer">Customer ${o.status === 'quote' ? 'quote' : 'copy'}</a>` : ''}
        <button class="btn" onclick="window.print()">Print cut sheet</button>
        ${o.status !== 'quote' && o.status !== 'cancelled' ? html`<a class="btn" href="/labels/order/${o.order_id}">Labels</a>` : ''}
        ${['confirmed', 'in_production', 'ready'].includes(o.status) && can('production') ? html`<a class="btn" href="/orders/${o.order_id}/pack">Pack &amp; check</a>` : ''}
        ${o.status === 'ready' && (can('production') || can('quotes')) ? html`<a class="btn primary" href="/orders/${o.order_id}/handoff">${atJob(o.fulfillment) ? 'Delivered…' : 'Picked up…'}</a>` : ''}
        ${(DELETABLE.includes(o.status) || o.status === 'invoiced') && isAdmin() ? deleteButton(`/orders/${o.order_id}/delete`, `${docName.toLowerCase()} ${o.order_number}`) : ''}
        ${o.status !== 'invoiced' && nextStatuses.length ? html`
        <form method="post" action="/orders/${o.order_id}/status" class="inline"${o.status === 'quote' ? html`
          data-order-check="${(o.customer_portal || o.from_portal) && !o.placed_in_portal ? `${o.customer_name} has not placed this order in their portal. ` : ''}Make this quote an order? The shop will buy metal and build it. The invoice goes to QuickBooks when it's Ready. Only do this when the customer says to go ahead."
          onsubmit="return !['confirmed','in_production','ready','completed'].includes(this.status.value) || confirm(this.dataset.orderCheck)"` : ''}>
          <input type="hidden" name="from_status" value="${o.status}">
          <select name="status" required><option value="">Change to…</option>${nextStatuses.map((s) => html`<option value="${s}">${STATUS_LABEL[s]}</option>`)}</select>
          ${o.need_by || o.status !== 'quote' ? '' : html`<label class="inline-date" title="Needed to approve a quote">Need by
            <input type="date" name="need_by"></label>`}
          ${o.status === 'quote' && nextStatuses.includes('cancelled') ? html`<label class="inline-date lost-reason" hidden>Why lost
            <select name="lost_reason"><option value="">Pick one…</option>${Object.entries(LOST_REASONS).map(([v, l]) =>
              html`<option value="${v}">${l}</option>`)}</select></label>
            <script>(() => { const f = document.currentScript.closest('form'), r = f.querySelector('.lost-reason');
              const sync = () => { r.hidden = f.status.value !== 'cancelled'; }; f.status.addEventListener('change', sync); sync(); })();</script>` : ''}
          ${o.status !== 'quote' ? html`<label class="check small tick-all" hidden><input type="checkbox" name="tick_all" value="1"> It's all made: tick any lines not ticked Done</label>
            <script>(() => { const f = document.currentScript.closest('form'), r = f.querySelector('.tick-all');
              const sync = () => { r.hidden = !['ready', 'completed'].includes(f.status.value); }; f.status.addEventListener('change', sync); sync(); })();</script>` : ''}
          <button class="btn">Change status</button>
        </form>` : ''}
      </div>
    </div>
    ${req.query.status_error ? html`<div class="alert no-print">${req.query.status_error}</div>` : ''}
    ${req.query.note ? html`<div class="notice no-print">${req.query.note}</div>` : ''}
    ${correctionBox(o, correcting, corrections, openCo)}
    ${openCo ? html`<div id="change-order">${ChangeOrders.staffBox(o, openCo, coLines, {
    canAck: can('production') || can('status'), canOk: can('quotes') || can('approve') || can('status'),
    canApprove: canApproveChange(), canWithdraw: can('quotes') || can('status'), prices: can('prices') })}</div>` : ''}
    ${o.status !== 'quote' && editable && can('quotes') && !openCo ? html`<p class="no-print muted small">This is an order: changes to lines, specs, drawings, prices or delivery
      become a change order that's approved before the shop or QuickBooks sees them. PO #, notes, contact details and a later Need by save straight away.</p>` : ''}
    ${o.status === 'quote' ? html`<p class="no-print quote-line"><strong>Quote, not an order.</strong> Nothing is bought or made until it's changed to Ordered.</p>` : ''}
    ${portalNote(o)}
    ${o.from_portal ? html`<p class="no-print muted small">The customer wrote this quote in the portal, at price list prices.</p>` : ''}
    ${o.status === 'quote' && o.valid_until && dateStr(o.valid_until) < todayStr() ? html`<div class="notice no-print">This quote expired on ${date(o.valid_until)}.
      ${can('quotes') ? html`<a class="btn small primary" href="/orders/${o.order_id}/edit?renew=1">Reopen with today's prices</a>
      <span class="muted small">Prices on the lines update to today's price list; check them, then Save. It's good for two more weeks.</span>` : ''}</div>` : ''}
    ${(o.from_portal || o.placed_in_portal) && o.need_by && Waiting.businessDays(dateStr(sentOn(o)), dateStr(o.need_by)) < Waiting.RUSH_DAYS
    ? html`<div class="alert no-print"><strong>Rush:</strong> ${o.placed_in_portal ? 'ordered' : 'sent'} ${Waiting.businessDays(dateStr(sentOn(o)), dateStr(o.need_by))} business days before its Need by date
      (${date(o.need_by)}). Under ${Waiting.RUSH_DAYS} business days isn't guaranteed; let the customer know if it can't be met.</div>` : ''}

    <section class="sheet">
      <div class="sheet-head">
        <div class="sheet-brand"><img src="/logo.svg" alt="High Plains Custom Metal">
          805 E Fox Farm Rd Unit B · Cheyenne, WY 82007 · (307) 331-6449</div>
        <div class="sheet-no"><div class="doc-title">${docName.toUpperCase()} ${o.order_number}</div>${o.current_rev ? html`<div class="rev-no">Rev ${o.current_rev}</div>` : ''}${o.status === 'quote' ? '' : STATUS_LABEL[o.status]}</div>
      </div>
      ${heldNos.length ? html`<div class="held-banner">CHANGE PENDING (CO-${openCo.co_no}): ${heldNos.length === 1 ? 'line' : 'lines'} ${heldNos.join(', ')}
        ${heldNos.length === 1 ? 'is' : 'are'} on hold. Don't make ${heldNos.length === 1 ? 'it' : 'them'} until the change is approved.</div>` : ''}
      <!-- Big enough to find the job in a stack of sheets (Tyler 2026-11-12). -->
      <div class="sheet-key">
        <div class="key key-need"><span>Need by</span><strong>${o.need_by ? html`${weekday(o.need_by)} ${date(o.need_by)}` : '—'}</strong></div>
        <div class="key key-cust"><span>Customer</span><strong><a href="/customers/${o.customer_id}">${o.customer_name}</a></strong>
          ${o.sales_rep ? html`<span class="key-rep">Sales rep: <strong>${o.sales_rep}</strong></span>` : ''}</div>
        <div class="key key-po"><span>Project / PO #</span><strong>${o.po_number || '—'}</strong></div>
      </div>
      <dl class="sheet-fields">
        <dt>Job name</dt><dd>${o.job_name}</dd>
        <dt>Job address</dt><dd>${o.job_address_text}</dd>
        <dt>${fulfillLabel(o.fulfillment)}</dt><dd>${o.status === 'quote'
          ? `Quoted ${date(o.quoted_on)}` : `Ordered ${date(o.ordered_on)}`}</dd>
        <dt>Phone</dt><dd>${o.contact_phone || o.customer_phone}</dd>
        <dt>Email</dt><dd>${o.contact_email || o.customer_email}</dd>
      </dl>

      ${o.sections.filter((s) => s.items.length).map((s) => html`
      <h3 class="area">${s.is_auto ? (s.label || 'Screws') : html`${AREA_LABEL[s.area]}${s.label ? `: ${s.label}` : ''}`}
        <span class="area-total">${sectionTotals(s.items)}</span></h3>
      <table class="lines">
        <thead><tr><th class="num">Qty</th><th>Length</th><th>Panel / profile</th><th>Gauge</th><th>Color</th>
          <th>Width</th><th class="done-col">Done</th></tr></thead>
        <tbody>${s.items.length ? s.items.map((i) => html`
          <tr class="${i.done_at ? 'line-done' : ''}${o.held.has(Number(i.order_item_id)) ? ' line-held' : ''}"><td class="num">${num(i.pieces)}</td><td>${i.length_display}</td>
          <td>${i.product_name}${i.rib ? html` <strong class="pitch">${ribText(i)}</strong>` : i.has_rib ? html` <strong class="pitch missing-pitch">Flat / Bead / Striation: ____</strong>` : ''}${i.pitch ? html` <strong class="pitch">Pitch ${i.pitch}</strong>` : i.needs_pitch ? html` <strong class="pitch missing-pitch">Pitch: ____</strong>` : ''}${i.dims ? html` <strong class="pitch">${i.dims}</strong>` : i.needs_dims ? html` <strong class="pitch missing-pitch">Size: top ____ x ____, sides ____</strong>` : ''}${i.description ? html`<div class="muted small">${i.description}</div>` : ''}
            ${i.attachments.length ? html`<div class="small">📎 Drawing below</div>` : ''}</td>
          <td>${i.gauge || ''}</td><td>${i.color_name}</td><td>${sizeCol(i)}</td>
          <td class="done-col">${doneCell(o, i)}</td></tr>${lineDrawings(o, i)}`)
        : html`<tr><td colspan="7" class="empty">Nothing in this section.</td></tr>`}</tbody>
      </table>`)}
      ${coilNeeded}

      <div class="sheet-foot">
        <div>
          ${o.customer_memo ? html`<p><strong>Note to customer:</strong> ${o.customer_memo}</p>` : ''}
          ${o.internal_notes ? html`<p class="no-print"><strong>Shop notes:</strong> ${o.internal_notes}</p>` : ''}
          ${o.handed_off_at ? html`<p><strong>${o.handoff_method === 'delivery' ? 'Delivered' : 'Picked up'}</strong>
            ${new Date(o.handed_off_at).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' })}${
            o.received_by ? `, received by ${o.received_by}` : ''}${o.handed_off_by ? ` (handed off by ${o.handed_off_by})` : ''}${
            o.handoff_note ? html`<br><span class="muted">${o.handoff_note}</span>` : ''}</p>` : ''}
          ${o.created_by || o.approved_by ? html`<p class="no-print muted small">${o.created_by ? `Written by ${o.created_by}` : ''}${
            o.created_by && o.approved_by ? ' · ' : ''}${o.approved_by ? `approved by ${o.approved_by}` : ''}${
            o.updated_by && o.updated_by !== o.created_by ? ` · last changed by ${o.updated_by}` : ''}</p>` : ''}
          <table class="shop-use">
            <tr><th>Completed by</th><td>${o.completed_by}</td><th>Inspected by</th><td>${o.inspected_by}</td></tr>
            <tr><th>Date</th><td>${date(o.completed_at)}</td><th></th><td></td></tr>
          </table>
        </div>
      </div>
    </section>
    ${prices ? html`
    <section class="no-print prices-block">
      <h2>Prices</h2>
      <p class="muted small">For the office only: prices don't show on the cut list, on screen or printed.</p>
      ${await qboLine(o)}
      ${await depositLine(o)}
      ${await manualDeposits(o)}
      <table class="list">
        <thead><tr><th class="num">Line</th><th>Item</th><th class="num">Billed</th><th class="num">Price</th><th class="num">Amount</th></tr></thead>
        <tbody>${o.sections.flatMap((s) => s.items).map((i) => html`
          <tr><td class="num">${i.line_no}</td><td>${num(i.pieces)} × ${i.length_display || ''} ${i.product_name}${i.color_name ? `, ${i.color_name}` : ''}</td>
          <td class="num">${billed(i)}</td><td class="num">${money(i.unit_price)}</td><td class="num">${money(i.line_total)}</td></tr>`)}</tbody>
      </table>
      <table class="totals">
        <tr><th>Materials</th><td>${money(o.lines_subtotal)}</td></tr>
        ${o.delivery_charge ? html`<tr><th>Delivery</th><td>${money(o.delivery_charge)}</td></tr>` : ''}
        ${Number(o.setup_charge) ? html`<tr><th>Machine setup</th><td>${money(o.setup_charge)}</td></tr>` : ''}
        ${o.discount_amount ? html`<tr><th>${discountLabel(o)}</th><td>−${money(o.discount_amount)}</td></tr>` : ''}
        ${totalsRows(o)}
      </table>
    </section>` : ''}
    ${MaterialOrders.staffSection(o, await MaterialOrders.list(o.order_id), {
    canEdit: can('quotes') || can('status') || can('inventory'), who: req.user.full_name || '',
    suppliers: (await query('SELECT name FROM suppliers WHERE active ORDER BY name')).rows.map((r) => r.name),
    staff: (await query('SELECT full_name FROM users WHERE active AND full_name IS NOT NULL ORDER BY full_name')).rows.map((r) => r.full_name) })}
    ${photosSection(o, await proof.photosRequired())}
    ${drawingsSection(o)}
    ${rentals}
    ${material}
    ${await require('./controls').orderSection(o)}
    ${await require('./work-orders').orderSection(o)}
    ${await require('./schedule').orderSection(o)}
    ${await require('./dispatch').orderSection(o)}
    ${await require('./profit').orderSection(o)}
    ${production}
    ${await historySection(o)}`,
    scripts: ['/production.js', '/attachments.js', '/photos.js', '/vendor/pdfjs/pdf.min.js', '/line-pdfs.js'],
  }));
});

// ---------------------------------------------------------------------------
// Length check photos: a tape measure on each line's pieces, taken before the
// order is marked ready. The customer sees them in the portal.
// ---------------------------------------------------------------------------
const ATTACH_TYPES = {
  'application/pdf': 'pdf', 'image/png': 'image', 'image/jpeg': 'image', 'image/gif': 'image', 'image/webp': 'image',
};
const ATTACH_MAX = 20 * 1024 * 1024;
const isImage = (a) => ATTACH_TYPES[a.content_type] === 'image';
const fileSize = (n) => (n >= 1024 * 1024 ? `${num(n / 1024 / 1024, 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const PHOTO_STATUSES = ['confirmed', 'in_production', 'ready', 'completed'];
const canPhoto = () => can('production') || can('drawings');

function photosSection(o, required) {
  if (!PHOTO_STATUSES.includes(o.status) && !o.photos.length) return '';
  const lines = o.sections.flatMap((sec) => sec.items).filter((i) => !['service', 'delivery'].includes(i.category) && !i.is_rental);
  if (!lines.length) return '';
  const add = PHOTO_STATUSES.includes(o.status) && canPhoto();
  const missing = lines.filter((i) => !i.photos.length).length;
  const packed = o.photos.filter((a) => !a.order_item_id);
  return html`
  <section id="photos" class="photos no-print">
    <h2>Length check photos</h2>
    <p class="muted small">${required ? 'Before it\'s marked ready, each line gets' : 'Optional for now: each line can get'} a photo of its pieces with a tape measure showing the length.
      ${missing ? (required ? html`<strong>${missing} of ${lines.length} line${lines.length === 1 ? '' : 's'} still need${missing === 1 ? 's' : ''} one.</strong>`
    : `${lines.length - missing} of ${lines.length} have one.`) : 'Every line has one.'}
      ${o.customer_portal ? 'The customer sees these in the portal.' : ''}</p>
    <table class="list photo-lines">
      <thead><tr><th>Line</th><th>Pieces</th><th>Photos</th></tr></thead>
      <tbody>${lines.map((i) => html`<tr class="${i.photos.length ? '' : 'needs-photo'}">
        <td>${i.line_no}</td>
        <td>${num(i.pieces)}${i.length_display ? html` × <strong>${i.length_display}</strong>` : ''} ${i.product_name}${i.color_name ? html`<div class="muted small">${i.color_name}</div>` : ''}</td>
        <td>${proof.photoCell({ orderId: o.order_id, lineId: i.order_item_id, photos: i.photos, canAdd: add, base: `/orders/${o.order_id}/attachments` })}
          ${add && require('../auth').canCorrect() ? i.photos.map((ph) => html`<form method="post" action="/orders/${o.order_id}/attachments/${ph.attachment_id}/delete" class="inline photo-remove"
            onsubmit="return confirm('Take this photo off? It stays in the order history.')"><input name="reason" placeholder="Why" required size="8"><button class="linkish small">take off</button></form>`) : ''}</td></tr>`)}
        ${packed.length || add ? html`<tr><td></td><td><strong>Packed &amp; loaded</strong><div class="muted small">The whole order, ready to go</div></td>
          <td>${proof.photoCell({ orderId: o.order_id, lineId: 'pack', photos: packed, canAdd: add, base: `/orders/${o.order_id}/attachments` })}</td></tr>` : ''}</tbody>
    </table>
    ${add ? html`<p class="muted small">On a phone, <a href="/shop/orders/${o.order_id}">Shop photos</a> has bigger camera buttons.</p>` : ''}
  </section>`;
}

router.post('/:id(\\d+)/photos', express.raw({ type: () => true, limit: ATTACH_MAX }), async (req, res) => {
  if (!canPhoto()) return res.status(403).json({ error: 'Your account can\'t add photos.' });
  const orderId = Number(req.params.id);
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (ATTACH_TYPES[type] !== 'image') return res.status(400).json({ error: 'That isn\'t a photo.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'The photo is empty.' });
  // line=pack: a photo of the whole order packed or loaded, not one line (Tyler 2026-11-16).
  const pack = req.query.line === 'pack';
  const { rows: [line] } = pack
    ? await query('SELECT status FROM orders WHERE order_id = $1', [orderId])
    : await query(`SELECT o.status FROM order_items oi JOIN orders o USING (order_id)
      WHERE oi.order_item_id = $1 AND oi.order_id = $2`, [Number(req.query.line) || 0, orderId]);
  if (!line) return res.status(400).json({ error: 'That line isn\'t on this order.' });
  if (!PHOTO_STATUSES.includes(line.status)) return res.status(400).json({ error: 'Photos are for approved orders.' });
  let filename = 'photo.jpg';
  try { filename = decodeURIComponent(req.get('x-filename') || '') || filename; } catch { /* keep default */ }
  const { rows: [a] } = await query(`
    INSERT INTO order_attachments (order_id, order_item_id, filename, content_type, byte_size, data, uploaded_by, is_proof)
    VALUES ($1, $2, $3, $4, $5, $6, $7, true) RETURNING attachment_id`,
  [orderId, pack ? null : Number(req.query.line), filename.slice(0, 200), type, req.body.length, req.body, userName()]);
  res.json({ ok: true, attachment_id: a.attachment_id });
});

// ---------------------------------------------------------------------------
// Drawings: files attached to the order or to one line (reMarkable exports,
// photos, PDFs). Pictures print on the cut sheet; PDFs open in a new tab.
// ---------------------------------------------------------------------------

// Drawings on a line, in a row under it on the cut sheet and the customer copy, on screen
// and on paper, with nothing to click (Tyler 2026-11-12). Pictures show as they are; PDFs
// are drawn into the page by /line-pdfs.js (a browser won't print an embedded PDF).
// cols: the table's column count; url(a): where the file is served.
function lineDrawingRow(files, { cols, url }) {
  if (!files.length) return '';
  return html`<tr class="line-drawing-row"><td colspan="2"></td><td colspan="${cols - 2}"><div class="line-drawings">${files.map((a) => {
    const u = url(a);
    return html`<div class="line-drawing">${isImage(a)
      ? html`<a class="line-thumb" href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="${a.filename}"></a>`
      : html`<div class="pdf-pages" data-pdf="${u}" data-name="${a.filename}"></div>`}
      <a class="small no-print" href="${u}" target="_blank" rel="noopener">📎 ${a.filename} (open full size)</a></div>`;
  })}</div></td></tr>`;
}
const lineDrawings = (o, i) => lineDrawingRow(i.attachments, { cols: 7, url: (a) => `/orders/${o.order_id}/attachments/${a.attachment_id}` });

function drawingsSection(o) {
  const items = o.sections.flatMap((s) => s.items);
  const lineLabel = (a) => (a.order_item_id ? `Line ${a.line_no}: ${a.product_name}` : 'Whole order');
  const canEdit = (o.status !== 'invoiced' || o.correcting) && o.status !== 'cancelled' && can('drawings');
  // On an order, drawings are added and removed through a change order (Tyler 2026-12-22).
  const ordered = o.status !== 'quote';
  const co = o.open_co;
  if (!o.attachments.length && !canEdit && !(o.pending_files || []).length) return '';
  return html`
  <section id="drawings" class="drawings${o.attachments.some((a) => !a.order_item_id) ? '' : ' no-print'}">
    <h2>Drawings &amp; files</h2>
    ${o.attachments.length ? '' : html`<p class="muted no-print">No drawings yet. Export the page from the reMarkable
      (Share, then PDF or PNG) and attach it here. Pictures (PNG or JPG) also print with the cut sheet.</p>`}
    ${o.attachments.map((a) => {
    const url = `/orders/${o.order_id}/attachments/${a.attachment_id}`;
    return html`
    <div class="drawing${a.order_item_id ? ' no-print' : ''}" id="drawing-${a.attachment_id}">
      <div class="drawing-head">
        <strong>${lineLabel(a)}</strong>
        <span class="muted small">${a.filename} · ${fileSize(a.byte_size)}${a.uploaded_by ? ` · added by ${a.uploaded_by}` : ''}${a.from_customer ? ' (customer)' : ''}</span>
        ${a.note ? html`<span>${a.note}</span>` : ''}
        <span class="actions no-print">
          <a class="btn small" href="${url}" target="_blank" rel="noopener">Open full size</a>
          ${a.retire_change_order_id ? html`<span class="badge badge-cancelled">Comes off with the change order</span>`
    : canEdit && ordered ? html`<form method="post" action="${url}/delete" class="inline" data-co="${co ? co.co_no : ''}"
            onsubmit="if (this.dataset.co) return confirm('Add removing this drawing to change order CO-' + this.dataset.co + '?');
              const r = prompt('Why is this drawing coming off? It comes off once the change order is approved.'); if (!r) return false; this.reason.value = r;">
            <input type="hidden" name="reason"><button class="btn small">Remove…</button></form>`
      : canEdit ? html`<form method="post" action="${url}/delete" class="inline"
            onsubmit="return confirm('Remove this drawing?')"><button class="btn small">Remove</button></form>` : ''}
        </span>
      </div>
      ${isImage(a) ? html`<a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="${a.filename}"></a>`
    // Drawn into the page, not embedded: Chrome's Print does nothing on a page with an
    // embedded PDF (Tyler 2026-11-12, HP-10040). Whole-order PDFs now print too.
    : html`<div class="pdf-pages" data-pdf="${url}" data-name="${a.filename}"></div>`}
    </div>`;
  })}
    ${(o.pending_files || []).length ? html`<div class="pending-files no-print"><h3>Waiting for a change order to be approved</h3>
      <ul>${o.pending_files.map((a) => html`<li><a href="/orders/${o.order_id}/attachments/${a.attachment_id}" target="_blank" rel="noopener">${a.filename}</a>
        <span class="muted small">${a.order_item_id ? `line ${a.line_no}` : 'whole order'}${a.uploaded_by ? ` · added by ${a.uploaded_by}` : ''}${a.from_customer ? ' (customer)' : ''}
          · ${a.change_order_id ? `in ${co && co.change_order_id === a.change_order_id ? `CO-${co.co_no}` : 'a change order'}` : 'not in a change order yet'}</span>
        ${canEdit ? html`<form method="post" action="/orders/${o.order_id}/attachments/${a.attachment_id}/delete" class="inline"
          onsubmit="return confirm('Delete this waiting file?')"><button class="btn small">Delete</button></form>` : ''}
        ${canEdit && !a.change_order_id ? html`<form method="post" action="/orders/${o.order_id}/attachments/${a.attachment_id}/to-change" class="inline">
          ${co ? '' : html`<input name="reason" required maxlength="1000" placeholder="Why (for the change order)">`}
          <button class="btn small">${co ? `Add to CO-${co.co_no}` : 'Start a change order with it'}</button></form>` : ''}</li>`)}</ul></div>` : ''}
    ${canEdit ? html`
    <form class="card attach-form no-print" data-action="/orders/${o.order_id}/attachments">
      ${ordered ? html`<p class="span2 small muted">${co ? `A new drawing goes in change order CO-${co.co_no} and onto the cut sheet once it's approved.`
    : 'This is an order: a new drawing goes in a change order and onto the cut sheet once it\'s approved.'}</p>
      ${co ? '' : html`<label>Reason for the change *<input name="reason" required maxlength="1000" placeholder="e.g. customer sent a corrected drip edge"></label>`}` : ''}
      <label>File (PDF, PNG or JPG)<input type="file" name="file" accept="application/pdf,image/png,image/jpeg,image/gif,image/webp" required></label>
      <label>For<select name="line">
        <option value="">Whole order</option>
        ${items.map((i) => html`<option value="${i.order_item_id}">
          Line ${i.line_no}: ${num(i.pieces)} × ${i.length_display || 'each'} ${i.product_name}</option>`)}
      </select></label>
      <label>Note<input name="note" placeholder="optional, e.g. bend order"></label>
      <button class="btn primary">Attach</button>
      <span class="attach-status muted small"></span>
    </form>` : ''}
  </section>`;
}

router.post('/:id(\\d+)/attachments', need('drawings'), express.raw({ type: () => true, limit: ATTACH_MAX }), async (req, res) => {
  const orderId = Number(req.params.id);
  const type = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ATTACH_TYPES[type]) return res.status(400).json({ error: 'Attach a PDF or a picture (PNG or JPG).' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'The file is empty.' });
  let filename = 'drawing';
  try { filename = decodeURIComponent(req.get('x-filename') || '') || filename; } catch { /* keep default */ }
  const lineId = req.query.line ? Number(req.query.line) : null;
  const { rows: [o] } = await query('SELECT status, correcting FROM orders WHERE order_id = $1', [orderId]);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (o.status === 'invoiced' && !o.correcting) return res.status(400).json({ error: 'This order is already invoiced.' });
  if (lineId) {
    const { rows } = await query('SELECT 1 FROM order_items WHERE order_item_id = $1 AND order_id = $2', [lineId, orderId]);
    if (!rows.length) return res.status(400).json({ error: 'That line isn\'t on this order.' });
  }
  // On an order (not a quote) a new drawing waits for a change order (Tyler 2026-12-22).
  const pending = o.status !== 'quote';
  const { rows: [a] } = await query(`
    INSERT INTO order_attachments (order_id, order_item_id, filename, content_type, byte_size, data, note, uploaded_by, pending)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING attachment_id`,
  [orderId, lineId, filename.slice(0, 200), type, req.body.length, req.body, (req.query.note || '').trim() || null, userName(), pending]);
  if (pending) {
    const coId = await ChangeOrders.drawingAdded(a.attachment_id, orderId, { who: userName(), reason: String(req.query.reason || '').trim().slice(0, 1000) });
    return res.json({ ok: true, attachment_id: a.attachment_id, change_order_id: coId,
      redirect: `/orders/${orderId}?note=${encodeURIComponent(coId ? 'Drawing added to the change order. It goes on the cut sheet once the change is approved.'
        : 'Drawing saved, waiting. Add a reason to put it in a change order.')}#${coId ? 'change-order' : 'drawings'}` });
  }
  res.json({ ok: true, attachment_id: a.attachment_id });
});

router.get('/:id(\\d+)/attachments/:aid(\\d+)', async (req, res) => {
  const { rows: [a] } = await query(
    'SELECT filename, content_type, data FROM order_attachments WHERE attachment_id = $1 AND order_id = $2',
    [req.params.aid, req.params.id]);
  if (!a) return res.status(404).send('File not found');
  res.set({
    'Content-Type': a.content_type,
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=86400',
  });
  res.send(a.data);
});

router.post('/:id(\\d+)/attachments/:aid(\\d+)/delete', need('drawings', 'production'), async (req, res) => {
  // Production can remove length check photos; drawings need the drawings permission.
  // A drawing on an order (not a quote) that isn't waiting on a change is retired through a
  // change order instead: revisions keep the file (Tyler 2026-12-22).
  const { rows: [cur] } = await query(`SELECT a.is_proof, a.pending, a.change_order_id, a.filename, o.status FROM order_attachments a JOIN orders o USING (order_id)
    WHERE a.attachment_id = $1 AND a.order_id = $2`, [req.params.aid, req.params.id]);
  if (cur && !cur.is_proof && !cur.pending && cur.status !== 'quote' && cur.status !== 'cancelled') {
    if (!can('drawings')) return res.status(403).send('Not allowed');
    try {
      await ChangeOrders.retireDrawing(Number(req.params.aid), Number(req.params.id), { who: userName(), reason: String(req.body.reason || '').trim().slice(0, 1000) });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      return res.redirect(`/orders/${req.params.id}?status_error=${encodeURIComponent(err.message)}#drawings`);
    }
    return res.redirect(`/orders/${req.params.id}?note=${encodeURIComponent('The drawing comes off once the change order is approved.')}#change-order`);
  }
  // Proof photos are evidence: only an Admin or Manager takes one off, with a reason, and it is
  // kept, marked removed (finding 26).
  if (cur && cur.is_proof) {
    if (!require('../auth').canCorrect()) {
      return res.redirect(`/orders/${req.params.id}?status_error=${encodeURIComponent('Only an Admin or Manager can take a photo off. Take another one instead.')}#photos`);
    }
    const why = String(req.body.reason || '').trim().slice(0, 500);
    if (!why) return res.redirect(`/orders/${req.params.id}?status_error=${encodeURIComponent('Say why the photo is coming off.')}#photos`);
    await query(`UPDATE order_attachments SET retired_at = now(), retired_by = $3, retire_reason = $4
      WHERE attachment_id = $1 AND order_id = $2 AND is_proof AND retired_at IS NULL`, [req.params.aid, req.params.id, userName(), why]);
    return res.redirect(`/orders/${req.params.id}?note=${encodeURIComponent('Photo taken off. It is kept in the order history.')}#photos`);
  }
  const { rows: [a] } = await query(`DELETE FROM order_attachments a USING orders o
    WHERE a.attachment_id = $1 AND a.order_id = $2 AND o.order_id = a.order_id AND o.status <> 'invoiced'
      AND NOT a.is_proof AND $3 RETURNING a.is_proof`,
  [req.params.aid, req.params.id, can('drawings')]);
  // A waiting drawing taken back off its change order.
  if (a && cur.pending && cur.change_order_id) {
    await query(`DELETE FROM change_order_lines WHERE co_line_id = (SELECT co_line_id FROM change_order_lines l JOIN change_orders co USING (change_order_id)
      WHERE l.change_order_id = $1 AND co.status = 'open' AND l.action = 'drawing' AND l.field = 'add' AND l.revised = $2 LIMIT 1)`, [cur.change_order_id, cur.filename]);
  }
  res.redirect(`/orders/${req.params.id}#${a && a.is_proof ? 'photos' : 'drawings'}`);
});

// A waiting drawing (say, one the customer sent after ordering) goes into a change order.
router.post('/:id(\\d+)/attachments/:aid(\\d+)/to-change', need('drawings'), async (req, res) => {
  const id = Number(req.params.id);
  const { rows: [a] } = await query('SELECT 1 FROM order_attachments WHERE attachment_id = $1 AND order_id = $2 AND pending AND change_order_id IS NULL',
    [req.params.aid, id]);
  if (!a) return res.redirect(`/orders/${id}#drawings`);
  const coId = await ChangeOrders.drawingAdded(Number(req.params.aid), id, { who: userName(), reason: String(req.body.reason || '').trim().slice(0, 1000) });
  res.redirect(coId ? `/orders/${id}#change-order` : `/orders/${id}?status_error=${encodeURIComponent('Say why, so the change order keeps a record.')}#drawings`);
});

// ---------------------------------------------------------------------------
// Tool rentals: each rental line on an approved order is one tool, checked out
// when the customer picks it up and back in when it's returned.
// ---------------------------------------------------------------------------
const canRent = () => can('inventory') || can('quotes');

// The deposit invoice (Tyler 2026-11-24): send one for part of the total before the full
// invoice, see whether it's paid, and change it until it is.
// Deposits received outside QuickBooks (finding 13): only people with the credit permission
// record them, with how they were paid and a reference; entries are never edited, only corrected.
async function manualDeposits(o) {
  if (!can('prices')) return '';
  const { rows } = await query('SELECT * FROM order_deposits WHERE order_id = $1 ORDER BY entered_at', [o.order_id]);
  const may = can('credit') && o.status !== 'quote' && o.status !== 'cancelled';
  if (!rows.length && !may) return '';
  const METHOD = { check: 'Check', cash: 'Cash', card: 'Card', ach: 'Bank transfer', other: 'Other', carried_over: 'Carried over', correction: 'Correction' };
  return html`<div class="no-print small" id="deposits-received"><strong>Deposits received outside QuickBooks:</strong> ${money(o.deposit_amount || 0)}
    ${rows.length ? html`<ul>${rows.map((d) => html`<li>${money(d.amount)} · ${METHOD[d.method] || d.method}${d.reference ? ` #${d.reference}` : ''} · received ${date(d.received_on)}
      · entered by ${d.entered_by} ${date(d.entered_at)}${d.note ? html` · <span class="muted">${d.note}</span>` : ''}</li>`)}</ul>` : ''}
    ${may ? html`<details><summary>Record a deposit received</summary>
      <form method="post" action="/orders/${o.order_id}/deposits" class="stack">
        <label>Amount ($; a negative amount corrects an earlier entry)<input name="amount" type="number" step="0.01" required></label>
        <label>How it was paid<select name="method" required><option value="">Choose…</option>${['check', 'cash', 'card', 'ach', 'other', 'correction'].map((m) => html`<option value="${m}">${METHOD[m]}</option>`)}</select></label>
        <label>Check, receipt or transaction number<input name="reference" maxlength="80"></label>
        <label>Received on<input name="received_on" type="date" value="${require('../denver').today()}" required></label>
        <label>Note (required for a correction)<input name="note" maxlength="500"></label>
        <button class="btn small">Record deposit</button></form>
      <p class="muted">Paid through a QuickBooks deposit invoice? That's counted on its own; don't enter it here too.</p></details>` : ''}</div>`;
}

router.post('/:id(\\d+)/deposits', need('credit'), async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body;
  const amt = Math.round(Number(b.amount) * 100) / 100;
  const back = (msg, err) => res.redirect(`/orders/${id}?${err ? 'status_error' : 'notice'}=${encodeURIComponent(msg)}#deposits-received`);
  const method = String(b.method || '');
  if (!Number.isFinite(amt) || amt === 0) return back('Enter the deposit amount.', true);
  if (!['check', 'cash', 'card', 'ach', 'other', 'correction'].includes(method)) return back('Say how the deposit was paid.', true);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.received_on || ''))) return back('Enter the date it was received.', true);
  const note = String(b.note || '').trim().slice(0, 500) || null;
  if ((amt < 0 || method === 'correction') && !note) return back('Say why: a correction needs a note.', true);
  if (['check', 'card', 'ach'].includes(method) && !String(b.reference || '').trim()) return back('Enter the check, receipt or transaction number.', true);
  try {
    await tx(async (db) => {
      const { rows: [o] } = await db.query('SELECT status::text AS status, deposit_amount FROM orders WHERE order_id = $1 FOR UPDATE', [id]);
      if (!o) throw new UserError('Order not found.');
      if (['quote', 'cancelled'].includes(o.status)) throw new UserError('Deposits are recorded on orders, not quotes or cancelled orders.');
      const next = Math.round((Number(o.deposit_amount || 0) + amt) * 100) / 100;
      if (next < 0) throw new UserError('That would make the deposits received less than zero.');
      await db.query(`INSERT INTO order_deposits (order_id, amount, method, reference, received_on, note, entered_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, amt, method, String(b.reference || '').trim().slice(0, 80) || null, b.received_on, note, userName()]);
      await db.query('UPDATE orders SET deposit_amount = $2, updated_at = now() WHERE order_id = $1', [id, next]);
      // The QuickBooks invoice shows deposits received: send the change if it's already there.
      const { rows: [inv] } = await db.query('SELECT qbo_invoice_id FROM orders WHERE order_id = $1', [id]);
      if (inv.qbo_invoice_id) await qbo.invoiceNeeded(db, id, { reason: 'Deposit recorded', by: userName() });
    });
  } catch (err) {
    if (err instanceof UserError) return back(err.message, true);
    throw err;
  }
  back(`Deposit ${amt < 0 ? 'correction' : ''} recorded.`);
});

router.post('/:id(\\d+)/qbo-check', need('prices'), async (req, res) => {
  const id = Number(req.params.id);
  await qbo.checkDeposits(id).catch(() => {});
  await qbo.checkInvoicesPaid(id).catch(() => {});
  res.redirect(`/orders/${id}?note=${encodeURIComponent('Checked QuickBooks.')}#prices`);
});

async function depositLine(o) {
  if (!can('prices') || !(await qbo.connected())) return '';
  const act = can('approve') || can('status');
  // A percent of the total, or a set dollar amount (Tyler 2026-12-04).
  const dollars = o.qbo_deposit_invoice_id && o.deposit_pct === null;
  const form = (label, pct) => html`<form method="post" action="/orders/${o.order_id}/qbo-deposit" class="inline"
      onsubmit="return confirm('${o.qbo_deposit_invoice_id ? 'Change' : 'Send'} the deposit invoice in QuickBooks?')">
      <input name="deposit_value" type="number" min="0.01" step="0.01" value="${dollars ? Number(o.deposit_invoice_amount).toFixed(2) : num(pct)}"
        style="width:6.5rem" aria-label="Deposit" required>
      <select name="deposit_kind" aria-label="Percent or dollars"><option value="pct" ${dollars ? '' : 'selected'}>% of total</option>
        <option value="amount" ${dollars ? 'selected' : ''}>$ amount</option></select>
      <button class="btn small">${label}</button></form>`;
  const err = o.deposit_error ? html`<span class="warn-text"> ${o.deposit_error}</span>` : '';
  // Paid status is read in the background; this asks QuickBooks now (finding 27: opening the page doesn't).
  const check = (o.qbo_deposit_invoice_id && !o.deposit_paid_at) || (o.qbo_invoice_id && !o.invoice_paid_at)
    ? html` <form method="post" action="/orders/${o.order_id}/qbo-check" class="inline"><button class="btn small">Check QuickBooks now</button></form>` : '';
  if (o.qbo_deposit_invoice_id) {
    const paid = o.deposit_paid_at ? html`<strong>Paid</strong> ${date(o.deposit_paid_at)}`
      : Number(o.deposit_balance) < Number(o.deposit_invoice_amount) ? html`<span class="warn-text">Part paid: ${money(o.deposit_balance)} still owed</span>`
        : html`<span class="warn-text">Not paid yet</span>`;
    const canChange = act && !o.deposit_paid_at && Number(o.deposit_balance ?? o.deposit_invoice_amount) >= Number(o.deposit_invoice_amount)
      && !o.qbo_invoice_id && o.status !== 'cancelled';
    return html`<p class="no-print small" id="deposit">Deposit invoice ${o.deposit_doc_number}: ${o.deposit_pct === null ? '' : `${num(o.deposit_pct)}%, `}${money(o.deposit_invoice_amount)}, sent ${date(o.deposit_invoiced_at)}. ${paid}.
      ${o.status === 'cancelled' ? html`<span class="warn-text">Cancelled: void or refund the deposit invoice in QuickBooks.</span>`
    : html`<span class="muted">It comes off the full invoice when the order is Ready.</span>`}
      ${canChange ? form('Change deposit', o.deposit_pct) : ''}${check}${err}</p>`;
  }
  if (!act || o.qbo_invoice_id || o.status === 'cancelled') return err ? html`<p class="no-print small" id="deposit">${err}</p>` : '';
  return html`<p class="no-print small" id="deposit">Need a deposit before buying materials? ${form('Send deposit invoice', o.deposit_pct || 50)}
    <span class="muted">Makes invoice ${o.order_number}-D in QuickBooks for that percent of the total with tax, or that dollar amount.</span>${err}</p>`;
}

// Where a confirmed order stands with QuickBooks, with a button to send it again.
async function qboLine(o) {
  if (!can('prices') || !(await qbo.connected())) return '';
  if (o.status === 'cancelled' && o.qbo_invoice_id && o.qbo_sync_status === 'voided') {
    return html`<p class="no-print muted small">Cancelled. Invoice ${o.qbo_doc_number} was voided in QuickBooks.</p>`;
  }
  if (o.status === 'cancelled' && o.qbo_invoice_id) {
    const voidBtn = isAdmin() ? html` <form method="post" action="/orders/${o.order_id}/qbo-void" class="inline"
        onsubmit="return confirm('Void invoice ${o.qbo_doc_number} in QuickBooks? This can\\'t be undone.')"><button class="btn small">Void it in QuickBooks</button></form>` : '';
    return html`<p class="no-print warn-text">Cancelled, but invoice ${o.qbo_doc_number} is still in QuickBooks: void or delete it there.${voidBtn}</p>`;
  }
  if (o.status === 'quote' && o.qbo_invoice_id) {
    return html`<p class="no-print warn-text">Invoice ${o.qbo_doc_number} went to QuickBooks when this was an order. It's a quote again, so void or delete that invoice in QuickBooks.</p>`;
  }
  if (!APPROVED.concat('invoiced').includes(o.status)) return '';
  const retry = can('approve') || can('status') ? html` <form method="post" action="/orders/${o.order_id}/qbo" class="inline">
    <button class="btn small">${o.qbo_invoice_id ? 'Send again' : 'Send to QuickBooks'}</button></form>` : '';
  // The number is taken in QuickBooks: by another customer's invoice, a credit memo or a receipt.
  const taken = !o.qbo_invoice_id && /already has an? [\w ]+ numbered|Duplicate Document Number/i.test(o.qbo_last_error || '') && (can('approve') || can('status'))
    ? html` <form method="post" action="/orders/${o.order_id}/qbo-renumber" class="inline"
        onsubmit="return confirm('Give this order the next free HP number and send it to QuickBooks? The other invoice is left alone.')">
      <button class="btn small primary">Use a new number</button></form>` : '';
  if (o.qbo_sync_status === 'error') return html`<p class="no-print"><span class="warn-text">Not in QuickBooks: ${o.qbo_last_error}</span>${retry}${taken}</p>`;
  if (o.qbo_invoice_id) {
    const paid = o.invoice_paid_at ? html` <strong>Paid</strong> ${date(o.invoice_paid_at)}.`
      : o.invoice_balance !== null && o.invoice_balance !== undefined ? html` ${money(o.invoice_balance)} still owed.` : '';
    return html`<p class="no-print muted small">In QuickBooks as invoice ${o.qbo_doc_number}.${paid}${retry}</p>`;
  }
  if (['confirmed', 'in_production'].includes(o.status)) return html`<p class="no-print muted small">The invoice goes to QuickBooks when this order is Ready.</p>`;
  if (o.qbo_sync_status === 'pending') return html`<p class="no-print muted small">Sending to QuickBooks…${o.qbo_last_error ? html` ${o.qbo_last_error}` : ''}</p>`;
  return html`<p class="no-print muted small">Not in QuickBooks yet${retry}</p>`;
}

async function rentalsSection(o, req) {
  const lines = o.sections.flatMap((s) => s.items).filter((i) => i.is_rental);
  const { rows: rentals } = await query(`
    SELECT r.*, t.name AS tool_name, t.tag,
           (COALESCE(r.returned_at, now()) AT TIME ZONE 'America/Denver')::date
             - (r.out_at AT TIME ZONE 'America/Denver')::date AS days,
           r.returned_at IS NULL AND r.due_back < (now() AT TIME ZONE 'America/Denver')::date AS overdue
    FROM tool_rentals r JOIN tools t USING (tool_id) WHERE r.order_id = $1 ORDER BY r.out_at`, [o.order_id]);
  if (!lines.length && !rentals.length) return '';
  const open = !NO_PRODUCTION.includes(o.status) && o.status !== 'invoiced' && canRent();
  const { rows: tools } = open ? await query(`
    SELECT t.tool_id, t.name, t.tag, t.rental_product_id FROM tools t
    WHERE t.status = 'available' AND t.rental_product_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM tool_rentals r WHERE r.tool_id = t.tool_id AND r.returned_at IS NULL)
    ORDER BY t.name, t.tag`) : { rows: [] };
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
  const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const rentalRow = (r, line) => {
    const days = Math.max(1, r.days);
    return html`<tr>
      <td>${line ? line.line_no : ''}</td>
      <td><a href="/tools/${r.tool_id}">${r.tool_name}</a>${r.tag ? html` <span class="muted">#${r.tag}</span>` : ''}</td>
      <td>${date(r.out_at)}${r.out_by ? html` <span class="muted small">${r.out_by}</span>` : ''}</td>
      <td>${date(r.due_back)}${r.overdue ? html` <span class="badge badge-cancelled">overdue</span>` : ''}</td>
      <td>${r.returned_at ? html`${date(r.returned_at)}${r.returned_by ? html` <span class="muted small">${r.returned_by}</span>` : ''}${
        r.return_note ? html`<div class="muted small">${r.return_note}</div>` : ''}` : html`<strong>Out</strong>`}</td>
      <td class="num">${days}${line && days > Number(line.pieces) ? html` <span class="badge badge-cancelled" title="Days billed on the order">billed ${num(line.pieces)}</span>` : ''}</td>
      <td class="num">${!r.returned_at && open ? html`<form method="post" action="/orders/${o.order_id}/rentals/${r.rental_id}/return" class="inline">
        <input name="note" placeholder="Condition / note" style="width:10rem">
        <button class="btn small primary">Returned</button></form>` : ''}</td></tr>`;
  };
  return html`
  <section class="no-print" id="rentals">
    <h2>Tool rentals</h2>
    ${req.query.rental_error ? html`<div class="alert">${req.query.rental_error}</div>` : ''}
    <table class="list">
      <thead><tr><th>Line</th><th>Tool</th><th>Picked up</th><th>Due back</th><th>Returned</th><th class="num">Days out</th><th></th></tr></thead>
      <tbody>
      ${lines.map((l) => {
        const mine = rentals.filter((r) => r.order_item_id === l.order_item_id);
        const out = mine.some((r) => !r.returned_at);
        const choices = tools.filter((t) => t.rental_product_id === l.product_id);
        return html`${mine.map((r) => rentalRow(r, l))}
        ${!out && !mine.length ? html`<tr><td>${l.line_no}</td><td colspan="5">${l.product_name}, ${num(l.pieces)} day${Number(l.pieces) === 1 ? '' : 's'}
          ${o.status === 'quote' ? html`<span class="muted">· approve the quote to check it out</span>`
          : open ? (choices.length ? html`<form method="post" action="/orders/${o.order_id}/rentals" class="inline rental-out">
              <input type="hidden" name="order_item_id" value="${l.order_item_id}">
              <select name="tool_id" required>${choices.map((t) => html`<option value="${t.tool_id}">${t.name}${t.tag ? ` #${t.tag}` : ''}</option>`)}</select>
              <label class="inline-date">Due back <input type="date" name="due_back" value="${addDays(today, Math.max(1, Math.ceil(Number(l.pieces))))}"></label>
              <button class="btn small primary">Picked up</button></form>`
            : html`<span class="muted">· no ${l.product_name.replace(/\s*\(per day\)/i, '')} is in the shop right now (see <a href="/tools">Tools</a>)</span>`) : ''}
          </td><td></td></tr>` : ''}`;
      })}
      ${rentals.filter((r) => !lines.some((l) => l.order_item_id === r.order_item_id)).map((r) => rentalRow(r, null))}
      </tbody>
    </table>
  </section>`;
}

router.post('/:id(\\d+)/rentals', async (req, res) => {
  if (!canRent()) return res.status(403).send('Not allowed');
  const back = (err) => res.redirect(`/orders/${req.params.id}${err ? `?rental_error=${encodeURIComponent(err)}` : ''}#rentals`);
  const { rows: [line] } = await query(`
    SELECT oi.order_item_id, oi.product_id, o.status FROM order_items oi JOIN orders o USING (order_id)
    JOIN products p ON p.product_id = oi.product_id
    WHERE oi.order_item_id = $1 AND oi.order_id = $2 AND p.is_rental`, [Number(req.body.order_item_id) || null, req.params.id]);
  if (!line) return back('That rental isn\'t on this order.');
  if (NO_PRODUCTION.includes(line.status) || line.status === 'invoiced') return back('Approve the quote before checking tools out.');
  const { rows: [tool] } = await query('SELECT tool_id FROM tools WHERE tool_id = $1 AND rental_product_id = $2 AND status = \'available\'',
    [Number(req.body.tool_id) || null, line.product_id]);
  if (!tool) return back('Pick a tool that matches the rental line.');
  const due = /^\d{4}-\d{2}-\d{2}$/.test(req.body.due_back || '') ? req.body.due_back : null;
  try {
    await query(`INSERT INTO tool_rentals (tool_id, order_id, order_item_id, due_back, out_by) VALUES ($1, $2, $3, $4, $5)`,
      [tool.tool_id, req.params.id, line.order_item_id, due, userName()]);
  } catch (err) {
    if (err.code !== '23505') throw err;
    return back('That tool is already out. Pick another one.');
  }
  back();
});

router.post('/:id(\\d+)/rentals/:rid(\\d+)/return', async (req, res) => {
  if (!canRent()) return res.status(403).send('Not allowed');
  await query(`UPDATE tool_rentals SET returned_at = now(), returned_by = $3, return_note = $4
    WHERE rental_id = $1 AND order_id = $2 AND returned_at IS NULL`,
  [req.params.rid, req.params.id, userName(), (req.body.note || '').trim() || null]);
  res.redirect(`/orders/${req.params.id}#rentals`);
});

// ---------------------------------------------------------------------------
// Production: which coils each line was run from
// ---------------------------------------------------------------------------
const NO_PRODUCTION = ['quote', 'cancelled'];

// ---------------------------------------------------------------------------
// Coil reserved for this order (Tyler 2026-12-22): what each cut line needs (with the waste
// allowance), what's cut, what's reserved on coils here or on the way, and what's short.
// Reserving by hand and not reserving for a line need a reason and are logged.
// ---------------------------------------------------------------------------
const MATERIAL_BADGE = { short: ['Coil short', 'badge-cancelled'], incoming: ['Coil on the way', 'badge-quote'], covered: ['Coil reserved', 'badge-completed'] };
const LINE_STATUS = {
  covered: ['Reserved', 'badge-completed'], incoming: ['On the way', 'badge-quote'], short: ['Short', 'badge-cancelled'],
  done: ['Cut', 'badge-ready'], not_tracked: ['Not tracked', ''], hold_off: ['Not reserved', ''],
};
const canReserve = () => can('inventory') || can('production');

async function materialSection(o, req) {
  if (!Reservations.ACTIVE.includes(o.status) && !req.query.material_error) return '';
  const { rows: needs } = await query(`
    SELECT n.*, oi.line_no, p.name AS product_name, col.label AS color_label, g.gauge
    FROM coil_line_needs n JOIN order_items oi USING (order_item_id) JOIN products p USING (product_id)
    LEFT JOIN v_colors col ON col.color_id = n.color_id LEFT JOIN gauges g ON g.gauge_id = n.gauge_id
    WHERE n.order_id = $1 ORDER BY oi.line_no`, [o.order_id]);
  if (!needs.length) return '';
  const { rows: res } = await query(`
    SELECT r.*, c.coil_tag, i.expected_on
    FROM coil_reservations r LEFT JOIN coils c USING (coil_id) LEFT JOIN coil_incoming i USING (incoming_id)
    WHERE r.order_id = $1 AND r.status = 'active' ORDER BY r.reservation_id`, [o.order_id]);
  const { rows: events } = await query(`SELECT e.*, c.coil_tag FROM coil_reservation_events e LEFT JOIN coils c USING (coil_id)
    WHERE e.order_id = $1 ORDER BY e.occurred_at DESC, e.event_id DESC LIMIT 40`, [o.order_id]);
  const edit = canReserve() && Reservations.ACTIVE.includes(o.status);
  const back = `/orders/${o.order_id}`;
  const { rows: coils } = edit ? await query(`
    SELECT c.coil_id, c.coil_tag, c.color_id, c.color_label, c.gauge_id, c.gauge, c.width_in, c.substrate, a.available_lf
    FROM v_coils c JOIN v_coil_availability a USING (coil_id) WHERE a.available_lf > 0 AND c.color_id = ANY($1)
    ORDER BY c.color_label, c.gauge, c.coil_tag`, [[...new Set(needs.map((n) => n.color_id).filter(Boolean))]]) : { rows: [] };
  const { rows: coming } = edit ? await query(`
    SELECT i.incoming_id, i.color_id, i.gauge_id, i.width_in, i.expected_on, col.label AS color_label, g.gauge, a.available_lf
    FROM coil_incoming i JOIN v_incoming_availability a USING (incoming_id) JOIN v_colors col ON col.color_id = i.color_id
    JOIN gauges g ON g.gauge_id = i.gauge_id WHERE a.available_lf > 0 AND i.color_id = ANY($1)`,
  [[...new Set(needs.map((n) => n.color_id).filter(Boolean))]]) : { rows: [] };
  const where = (r) => (r.coil_id ? html`<a href="/coils/${r.coil_id}">${r.coil_tag}</a>`
    : html`on the way${r.expected_on ? `, due ${date(r.expected_on)}` : ''}`);
  const fitsLine = (n, x) => x.color_id === n.color_id && Number(x.gauge_id) === Number(n.gauge_id) && Math.abs(Number(x.width_in) - Number(n.width_in)) <= 0.0625;
  const EVENT = {
    reserve: 'Reserved', manual_reserve: 'Reserved by hand', release: 'Let go', consume: 'Cut', unconsume: 'Run undone, back',
    move: 'Moved', hold_off: 'Stopped reserving', resume: 'Reserving again',
  };
  return html`
  <section class="no-print" id="coil-reserved">
    <h2>Coil reserved ${MATERIAL_BADGE[o.material_status] ? html`<span class="badge ${MATERIAL_BADGE[o.material_status][1]}">${MATERIAL_BADGE[o.material_status][0]}</span>` : ''}</h2>
    ${req.query.material_error ? html`<div class="alert">${req.query.material_error}</div>` : ''}
    <table class="list">
      <thead><tr><th>Line</th><th>Coil</th><th class="num">Needs</th><th class="num">Cut</th><th>Reserved</th><th class="num">Short</th><th></th></tr></thead>
      <tbody>${needs.map((n) => {
    const mine = res.filter((r) => Number(r.order_item_id) === Number(n.order_item_id));
    const st = LINE_STATUS[n.status] || [n.status, ''];
    return html`<tr>
        <td>${n.line_no}. ${n.product_name}</td>
        <td>${n.color_id ? html`${n.color_label}, ${n.gauge} ga, ${n.width_in ? `${CoilNeed.inches(n.width_in)}"` : 'width not set'}${n.substrate ? `, ${n.substrate}` : ''}` : html`<span class="muted">no color</span>`}</td>
        <td class="num">${num(n.need_lf, 1)} LF${Number(n.waste_pct) ? html` <span class="muted small">(${num(n.base_lf, 1)} + ${num(n.waste_pct, 1)}%)</span>` : ''}</td>
        <td class="num">${Number(n.cut_lf) ? `${num(n.cut_lf, 1)} LF` : ''}</td>
        <td>${mine.length ? mine.map((r) => html`<div>${num(r.lf - r.consumed_lf, 1)} LF ${where(r)}${r.source === 'manual' ? html` <span class="muted small" title="${r.reason}">by hand</span>` : ''}
          ${edit ? html`<form method="post" action="${back}/material/release/${r.reservation_id}" class="inline"
              onsubmit="const w = prompt('Why let go of this coil? The line stops reserving until someone reserves for it again.'); if (!w) return false; this.reason.value = w;">
              <input type="hidden" name="reason"><button class="btn small">Let go</button></form>` : ''}</div>`) : ''}
          ${n.hold_off ? html`<span class="muted small">Not reserved: ${n.hold_off_reason} (${n.hold_off_by})</span>` : ''}</td>
        <td class="num">${Number(n.short_lf) ? html`<strong class="warn-text">${num(n.short_lf, 1)} LF</strong>` : ''} <span class="badge ${st[1]}">${st[0]}</span></td>
        <td class="num">${edit && n.status !== 'done' && n.status !== 'not_tracked' ? html`<form method="post" action="${back}/material/hold" class="inline"
            ${n.hold_off ? '' : raw(`onsubmit="const w = prompt('Why not reserve coil for this line? (e.g. cutting it from a drop)'); if (!w) return false; this.reason.value = w;"`)}>
            <input type="hidden" name="order_item_id" value="${n.order_item_id}"><input type="hidden" name="hold" value="${n.hold_off ? '0' : '1'}"><input type="hidden" name="reason">
            <button class="btn small">${n.hold_off ? 'Reserve again' : 'Don\'t reserve'}</button></form>` : ''}</td></tr>`;
  })}</tbody>
    </table>
    ${edit ? html`<details class="card"><summary><strong>Reserve by hand</strong> <span class="muted small">pick the coil yourself; a different color, gauge or width is allowed with a reason</span></summary>
      <form method="post" action="${back}/material/reserve" class="form-grid" style="margin-top:.8rem">
        <label class="span2">Line *<select name="order_item_id" required><option value="">Pick a line…</option>
          ${needs.filter((n) => n.status !== 'done' && n.status !== 'not_tracked').map((n) => html`<option value="${n.order_item_id}">${n.line_no}. ${n.product_name} (${num(n.need_lf, 1)} LF${Number(n.short_lf) ? `, ${num(n.short_lf, 1)} short` : ''})</option>`)}</select></label>
        <label class="span2">Coil *<select name="source" required><option value="">Pick a coil…</option>
          ${coils.map((c) => html`<option value="c:${c.coil_id}">${c.coil_tag}: ${c.color_label}, ${c.gauge} ga, ${num(c.width_in, 3)}" (${num(c.available_lf, 1)} LF free)${needs.some((n) => fitsLine(n, c)) ? '' : ' - different size'}</option>`)}
          ${coming.map((i) => html`<option value="i:${i.incoming_id}">On the way: ${i.color_label}, ${i.gauge} ga, ${num(i.width_in, 3)}"${i.expected_on ? `, due ${date(i.expected_on)}` : ''} (${num(i.available_lf, 1)} LF free)</option>`)}
        </select></label>
        <label>Feet<input name="lf" type="number" step="0.1" min="0.1" placeholder="what it still needs"></label>
        <label class="span2">Why *<input name="reason" required placeholder="e.g. use the partial coil on the machine"></label>
        <div class="span2 actions"><button class="btn primary">Reserve</button>
          <button class="btn" formaction="${back}/material/refigure" formnovalidate>Let the CRM pick again</button></div>
      </form></details>` : ''}
    ${events.length ? html`<details><summary class="muted small">Coil history (${events.length}${events.length === 40 ? '+' : ''})</summary>
      <table class="list small"><tbody>${events.map((e) => html`<tr><td>${date(e.occurred_at)}</td><td>${EVENT[e.action] || e.action}</td>
        <td>${e.lf !== null ? `${num(e.lf, 1)} LF` : ''}${e.coil_tag ? ` · ${e.coil_tag}` : e.incoming_id ? ' · on the way' : ''}</td><td>${e.reason || ''}</td><td>${e.performed_by || ''}</td></tr>`)}</tbody></table></details>` : ''}
  </section>`;
}

const materialRoute = (fn) => async (req, res) => {
  const id = Number(req.params.id);
  try {
    await tx((db) => fn(db, id, req.body || {}, req));
    res.redirect(`/orders/${id}#coil-reserved`);
  } catch (err) {
    if (!(err instanceof Reservations.ReservationError) && err.code !== 'P0001') throw err;
    res.redirect(`/orders/${id}?material_error=${encodeURIComponent(err.message)}#coil-reserved`);
  }
};
const materialOrderOk = async (db, id) => {
  const { rows: [o] } = await db.query('SELECT status::text AS status FROM orders WHERE order_id = $1', [id]);
  if (!o || !Reservations.ACTIVE.includes(o.status)) throw new Reservations.ReservationError('Coil is only reserved while an order is Ordered or In production.');
};
router.post('/:id(\\d+)/material/reserve', need('inventory', 'production'), materialRoute(async (db, id, b) => {
  await materialOrderOk(db, id);
  const [kind, ref] = String(b.source || '').split(':');
  if (!['c', 'i'].includes(kind) || !Number(ref)) throw new Reservations.ReservationError('Pick a coil.');
  await Reservations.manualReserve(db, {
    orderId: id, orderItemId: Number(b.order_item_id), coilId: kind === 'c' ? Number(ref) : null, incomingId: kind === 'i' ? Number(ref) : null,
    lf: Number(b.lf) || null, who: userName(), reason: b.reason,
  });
}));
router.post('/:id(\\d+)/material/release/:rid(\\d+)', need('inventory', 'production'), materialRoute(async (db, id, b, req) => {
  await materialOrderOk(db, id);
  await Reservations.manualRelease(db, { orderId: id, reservationId: Number(req.params.rid), who: userName(), reason: b.reason });
}));
router.post('/:id(\\d+)/material/hold', need('inventory', 'production'), materialRoute(async (db, id, b) => {
  await materialOrderOk(db, id);
  await Reservations.setHoldOff(db, { orderId: id, orderItemId: Number(b.order_item_id), hold: b.hold === '1', who: userName(), reason: b.reason });
}));
router.post('/:id(\\d+)/material/refigure', need('inventory', 'production'), materialRoute(async (db, id) => {
  await materialOrderOk(db, id);
  await Reservations.sync(db, id, userName(), 'Picked again');
}));

async function productionSection(o, req) {
  const items = o.sections.flatMap((s) => s.items.map((i) => ({ ...i, area: s.area })))
    .filter((i) => RUNNABLE.includes(i.category));
  if (!items.length) return '';
  const { rows: runs } = await query(`
    SELECT r.*, fn_format_length(r.length_in) AS length_display, oi.line_no, oi.color_id AS line_color_id,
           c.coil_tag, c.color_id AS coil_color_id, c.color_label AS coil_color, c.gauge AS coil_gauge
    FROM production_runs r
    JOIN order_items oi USING (order_item_id)
    JOIN v_coils c USING (coil_id)
    WHERE oi.order_id = $1 ORDER BY r.run_at, r.production_run_id`, [o.order_id]);
  const runPieces = (id) => runs.filter((r) => r.order_item_id === id).reduce((a, r) => a + r.pieces, 0);
  const canLog = !NO_PRODUCTION.includes(o.status) && o.status !== 'invoiced' && can('production');
  const { rows: coils } = canLog ? await query(`
    SELECT coil_id, coil_tag, color_id, color_label, gauge_id, gauge, width_in, current_lf
    FROM v_coils WHERE status IN ('received','in_stock','on_machine')
    ORDER BY color_label, gauge, coil_tag`) : { rows: [] };
  const back = `/orders/${o.order_id}`;
  // Optional until the coil inventory is counted (Tyler 2026-11-05): folded away unless used.
  const open = runs.length || req.query.error;
  return html`
  <details class="no-print" id="production" ${open ? 'open' : ''}>
    <summary><h2 class="inline-h">Coil used <span class="muted small">(optional)</span></h2></summary>
    <p class="muted small">Not needed to finish an order: tick lines done on the cut list instead. Log which coil a line
      was run from here once the coil inventory is counted.</p>
    ${req.query.error ? html`<div class="alert">${req.query.error}</div>` : ''}
    <table class="list">
      <thead><tr><th>Line</th><th>Run</th><th>Coil</th><th class="num">Used</th><th>By</th><th>When</th><th></th></tr></thead>
      <tbody>${runs.length ? runs.map((r) => html`<tr>
        <td>${r.line_no}</td><td>${r.pieces} × ${r.length_display}</td>
        <td><a href="/coils/${r.coil_id}">${r.coil_tag}</a> ${r.coil_color}
          ${r.coil_color_id !== r.line_color_id ? html`<span class="badge badge-cancelled">different color</span>` : ''}</td>
        <td class="num">${num(r.lf_used, 1)} LF${r.scrap_lf ? html` <span class="muted small">(${num(r.scrap_lf, 1)} scrap)</span>` : ''}</td>
        <td>${r.operator}</td><td>${date(r.run_at)}</td>
        <td class="num">${canLog ? html`<form method="post" action="/runs/${r.production_run_id}/undo" class="inline"
            onsubmit="return confirm('Take this run back? The footage goes back on the coil and the run is kept in the history.')">
            <input type="hidden" name="back" value="${back}"><input name="reason" placeholder="Why" required size="10"><button class="btn small">Take back</button></form>` : ''}</td></tr>`)
      : html`<tr><td colspan="7" class="empty">Nothing has been run for this order yet.</td></tr>`}</tbody>
    </table>
    ${o.status === 'quote' ? html`<p class="muted">Confirm the order to start logging production.</p>` : ''}
    ${canLog ? html`
    <form method="post" action="/orders/${o.order_id}/runs" class="card form-grid run-form" style="margin-top:1rem">
      <label class="span2">Line *<select name="order_item_id" required>
        <option value="">Pick a line…</option>
        ${items.map((i) => html`<option value="${i.order_item_id}" data-pieces="${Math.max(0, i.pieces - runPieces(i.order_item_id))}"
            data-length="${i.length_in ?? i.per_length_in ?? ''}" data-girth="${lineGirth(i) ?? ''}" data-color="${i.color_id ?? ''}" data-gauge="${i.product_gauge_id ?? ''}"
>
          ${i.line_no}. ${AREA_LABEL[i.area]}: ${num(i.pieces)} × ${i.length_display || 'each'} ${i.product_name}${i.color_name ? `, ${i.color_name}` : ''}
          (${runPieces(i.order_item_id)} of ${num(i.pieces)} run)</option>`)}
      </select></label>
      <label class="span2">Coil *<select name="coil_id" required>
        <option value="">Pick a coil…</option>
        ${coils.map((c) => html`<option value="${c.coil_id}" data-color="${c.color_id}" data-gauge="${c.gauge_id}" data-width="${c.width_in}">
          ${c.coil_tag}: ${c.color_label}, ${c.gauge} ga, ${num(c.width_in, 3)}" (${num(c.current_lf, 0)} LF left)</option>`)}
      </select></label>
      <div class="span2 alert run-warning" hidden></div>
      <label>Pieces *<input name="pieces" type="number" min="1" step="1" required></label>
      <label>Length<span class="row"><input name="ft" inputmode="numeric" placeholder="ft"><span class="unit">'</span>
        <input name="inch" placeholder="in"><span class="unit">"</span></span></label>
      <label>Coil feet used<input name="lf_used" type="number" step="0.1" min="0"></label>
      <label>Of that, scrap (LF)<input name="scrap_lf" type="number" step="0.1" min="0" placeholder="0"></label>
      <label>By<input name="operator" value="${userName()}"></label>
      ${canApproveChange() ? html`<label class="span2 run-confirm" hidden>OK a coil that doesn't match (Admin/Manager, recorded)<input name="override_reason" placeholder="Why this coil is OK"></label>` : ''}
      <label>Scrap reason<select name="scrap_reason"><option value="">Pick if there's scrap…</option>${(await query('SELECT code, label FROM scrap_reasons WHERE active ORDER BY sort_order')).rows.map((r) => html`<option value="${r.code}">${r.label}</option>`)}</select></label>
      <details class="span2 scrap-more"><summary>More about the scrap (optional)</summary><div class="grid2">
        <label>Kind<select name="scrap_class"><option value="">Pick…</option><option value="unrecoverable">Unrecoverable scrap</option><option value="recyclable">Recyclable scrap</option>
          <option value="remnant">Leftover we can use (remnant)</option><option value="supplier_claim">Bad from the supplier (claim)</option><option value="customer_billable">Customer pays for it</option></select></label>
        <label>Scrap width (in)<input name="scrap_width_in" type="number" step="0.001" min="0" placeholder="whole coil width"></label>
        <label>Scrap weight (lb)<input name="scrap_weight_lb" type="number" step="0.1" min="0"></label>
        <label>Scrap sold for ($)<input name="scrap_recovery" type="number" step="0.01" min="0"></label>
      </div></details>
      ${await require('./profit').remakePick(o.order_id)}
      <label class="check span2"><input type="checkbox" name="use_reserved" value="1"> Cut into coil reserved for other orders (they reserve from other coils)</label>
      ${o.held && o.held.size ? html`<label class="check span2"><input type="checkbox" name="held_ok" value="1"> Cut a line on hold anyway (a change to it is waiting)</label>` : ''}
      <div class="span2 actions"><button class="btn primary">Log run</button></div>
      <p class="span2 muted small"><span class="run-across"></span> Coil feet used fills in as pieces × length
        (for trim with a flat width set, pieces that fit side by side across the coil share the same footage). Change it if more came off the coil,
        and put any wasted footage under scrap.</p>
    </form>` : ''}
  </details>`;
}

// ---------------------------------------------------------------------------
// Done boxes on the cut list: tick a line when it's made; the date and the
// initials of whoever ticked it show beside the box (Tyler 2026-11-05).
// ---------------------------------------------------------------------------
const DONE_STATUSES = ['confirmed', 'in_production', 'ready', 'completed'];
const canTick = (o) => DONE_STATUSES.includes(o.status) && (can('production') || can('status'));
const initials = (name) => String(name || '').split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase()).join('') || null;
const shortDate = (d) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/Denver', month: 'numeric', day: 'numeric', year: '2-digit' });

function doneCell(o, i) {
  const mark = i.done_at ? html`<span class="done-mark" title="${i.done_by_name || ''}">${shortDate(i.done_at)} ${i.done_by || ''}</span>` : '';
  if (!canTick(o)) return html`<span class="done-box">${i.done_at ? '☑' : '☐'}</span> ${mark}`;
  if (!i.done_at && o.held && o.held.has(Number(i.order_item_id))) return html`<span class="held-tag" title="A change to this line is waiting for approval">On hold</span>`;
  return html`<form method="post" action="/orders/${o.order_id}/lines/${i.order_item_id}/done" class="inline done-form">
    <label class="done-label"><input type="checkbox" name="done" value="1" ${i.done_at ? 'checked' : ''}
      onchange="this.form.submit()" aria-label="Line ${i.line_no} done"> ${mark}</label>
    <noscript><button class="btn small">Save</button></noscript></form>`;
}

router.post('/:id(\\d+)/lines/:line(\\d+)/done', async (req, res) => {
  const orderId = Number(req.params.id);
  const back = `/orders/${orderId}`;
  const { rows: [o] } = await query('SELECT order_id, status FROM orders WHERE order_id = $1', [orderId]);
  if (!o) return res.status(404).send('Order not found');
  if (!canTick(o)) return res.redirect(`${back}?status_error=${encodeURIComponent('Lines can be ticked done once the quote is Ordered.')}`);
  if (req.body.done === '1' && (await ChangeOrders.heldLines(orderId)).has(Number(req.params.line))) {
    return res.redirect(`${back}?status_error=${encodeURIComponent('That line is on hold: a change to it is waiting for approval.')}#change-order`);
  }
  const name = userName();
  try {
  await tx(async (db) => {
    if (req.body.done === '1') {
      await OrderStatus.startWork(db, orderId);
      await db.query(`UPDATE order_items SET done_at = COALESCE(done_at, now()), done_by = COALESCE(done_by, $3), done_by_name = COALESCE(done_by_name, $4)
        WHERE order_item_id = $1 AND order_id = $2`, [Number(req.params.line), orderId, initials(name), name]);
    } else {
      await db.query('UPDATE order_items SET done_at = NULL, done_by = NULL, done_by_name = NULL WHERE order_item_id = $1 AND order_id = $2',
        [Number(req.params.line), orderId]);
    }
    await Reservations.sync(db, orderId, name, req.body.done === '1' ? 'Line ticked done' : 'Line un-ticked');
  });
  } catch (err) {
    if (err instanceof OrderStatus.StatusError) return res.redirect(`${back}?status_error=${encodeURIComponent(`Not ticked: ${err.message}`)}#controls`);
    throw err;
  }
  res.redirect(back);
});

router.post('/:id(\\d+)/runs', need('production'), async (req, res) => {
  const orderId = Number(req.params.id);
  const b = req.body;
  // From a work order page: back there (Tyler 2026-12-22).
  const woBack = Number(b.work_order_id) ? `/work-orders/${Number(b.work_order_id)}` : null;
  const back = (msg) => res.redirect(woBack ? `${woBack}?error=${encodeURIComponent(msg)}#runs` : `/orders/${orderId}?error=${encodeURIComponent(msg)}#production`);
  const { rows: [line] } = await query(`
    SELECT oi.*, p.category, p.gauge_id AS product_gauge_id, p.girth_in AS product_girth_in,
           p.flat_extra_in AS product_flat_extra, o.status, o.order_number, col.label AS color_label
    FROM order_items oi JOIN products p USING (product_id) JOIN orders o USING (order_id)
    LEFT JOIN v_colors col ON col.color_id = oi.color_id
    WHERE oi.order_item_id = $1 AND oi.order_id = $2`, [Number(b.order_item_id), orderId]);
  if (!line) return back('Pick a line.');
  if (NO_PRODUCTION.includes(line.status) || line.status === 'invoiced') return back('Production can\'t be logged on this order.');
  const { rows: [coil] } = await query('SELECT * FROM v_coils WHERE coil_id = $1', [Number(b.coil_id)]);
  if (!coil) return back('Pick a coil.');
  const pieces = Number(b.pieces);
  if (!(pieces > 0) || !Number.isInteger(pieces)) return back('Enter a whole number of pieces.');
  let len = feetInches(b.ft, b.inch);
  if (Number.isNaN(len)) return back('The length isn\'t readable. Use feet, then inches like 6 or 6 1/2.');
  len = len || line.length_in;
  if (!(len > 0)) return back('Enter the length that was cut.');

  // The line's work order: open, not on hold (Tyler 2026-12-22).
  const wo = await WorkOrders.forLine({ query }, line.order_item_id);
  if (wo && wo.status === 'on_hold') return back(`Work order W${wo.seq} is on hold: ${wo.hold_reason}`);
  if (wo && ['qc', 'done'].includes(wo.status) && b.after_qc !== '1') return back(`Work order W${wo.seq} is ${wo.status === 'qc' ? 'waiting for QC' : 'done'}. Send it back from QC first.`);
  // The same color name from another supplier, another gauge, coil width or base metal doesn't
  // match. Using it anyway needs an Admin or Manager's OK, with a reason, recorded (Tyler 2026-12-22).
  const problems = await WorkOrders.mismatch({ query }, line.order_item_id, coil.coil_id);
  let overrideId = null;
  if (problems.length) {
    const ok = await WorkOrders.validOverride({ query }, line.order_item_id, coil.coil_id, problems);
    if (ok) overrideId = ok.override_id;
    else if (!canApproveChange()) {
      return back(`Check the coil: ${problems.join(', and ')}. An Admin or Manager has to OK this coil for the line (with a reason) before it can be used.`);
    } else if (!String(b.override_reason || '').trim()) {
      return back(`Check the coil: ${problems.join(', and ')}. To use it anyway, give a reason under "OK a coil that doesn't match".`);
    }
  }
  // A line a waiting change order touches is on hold (Tyler 2026-12-22).
  if ((await ChangeOrders.heldLines(orderId)).has(Number(line.order_item_id)) && b.held_ok !== '1') {
    return back(`Line ${line.line_no} is on hold: a change to it is waiting for approval. Tick "Cut a line on hold anyway" only if the office said to.`);
  }

  const typed = Number(b.lf_used);
  const scrap = Number(b.scrap_lf) || 0;
  // Footage typed in already includes scrap; otherwise it's pieces x length plus scrap.
  const girth = lineGirth(line);
  const used = typed > 0 ? typed : footage(pieces, len, { girth, coilWidth: coil.width_in }) + scrap;
  if (scrap > used) return back('Scrap can\'t be more than the coil feet used.');
  const who = (b.operator || '').trim() || userName();
  const Production = require('../production');
  try {
    await tx(async (db) => {
      await db.query('SELECT 1 FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
      // Coil checks shared with stock runs and shearing (finding 17): usable coil, and footage
      // promised to other lines only when told to (those orders then reserve from other coils).
      await Production.protect(db, { coilId: coil.coil_id, lf: used, orderItemId: line.order_item_id, useReserved: b.use_reserved === '1' });
      if (problems.length && !overrideId) {
        overrideId = (await WorkOrders.override(db, { orderItemId: line.order_item_id, coilId: coil.coil_id, workOrderId: wo && wo.work_order_id,
          problems, reason: String(b.override_reason).trim(), who: userName() })).override_id;
      }
      const scrapReason = scrap > 0 && b.scrap_reason ? String(b.scrap_reason) : null;
      const posNum = (v) => (v === undefined || v === '' || !(Number(v) >= 0) ? null : Number(v));
      const scrapClass = scrap > 0 && ['unrecoverable', 'recyclable', 'remnant', 'supplier_claim', 'customer_billable'].includes(b.scrap_class) ? b.scrap_class : null;
      const ncrId = b.ncr_id ? (await db.query("SELECT ncr_id FROM nonconformances WHERE ncr_id = $1 AND order_id = $2 AND status IN ('open', 'approved')", [Number(b.ncr_id), orderId])).rows.map((x) => x.ncr_id)[0] || null : null;
      await db.query(`
        INSERT INTO production_runs (coil_id, order_item_id, pieces, length_in, lf_used, scrap_lf, operator, work_order_id, scrap_reason, override_id,
          scrap_class, scrap_width_in, scrap_weight_lb, scrap_recovery, ncr_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, (SELECT code FROM scrap_reasons WHERE code = $9), $10, $11, $12, $13, $14, $15)`,
      [coil.coil_id, line.order_item_id, pieces, len, Math.round(used * 10) / 10, scrap,
        (b.operator || '').trim() || null, wo ? wo.work_order_id : null, scrapReason, overrideId,
        scrapClass, scrap > 0 ? posNum(b.scrap_width_in) : null, scrap > 0 ? posNum(b.scrap_weight_lb) : null, scrap > 0 ? posNum(b.scrap_recovery) : null, ncrId]);
      await OrderStatus.startWork(db, orderId);
      if (wo) {
        await db.query(`UPDATE work_orders SET status = CASE WHEN status = 'planned' THEN 'in_progress' ELSE status END,
          actual_start = COALESCE(actual_start, now()), operator = COALESCE(operator, $2) WHERE work_order_id = $1`, [wo.work_order_id, who]);
        await WorkOrders.event(db, wo.work_order_id, 'run', `Line ${line.line_no}: ${pieces} pcs from coil ${coil.coil_tag}, ${Math.round(used * 10) / 10} LF${scrap ? ` (${scrap} scrap)` : ''}`, who);
      }
      await Reservations.sync(db, orderId, who, 'Run logged');
      await Reservations.rebalance(db, { coilId: coil.coil_id }, who, `Coil ${coil.coil_tag} cut for ${line.order_number || 'another order'}`);
    });
    res.redirect(woBack ? `${woBack}#runs` : `/orders/${orderId}#production`);
  } catch (err) {
    if (err instanceof Production.CoilUseError || err instanceof OrderStatus.StatusError) return back(err.message);
    const msg = runError(err);
    if (!msg) throw err;
    back(msg);
  }
});

module.exports = router;
module.exports.loadOrder = loadOrder;
module.exports.loadCatalog = loadCatalog;
module.exports.saveOrder = saveOrder;
module.exports.dbMessage = dbMessage;
module.exports.UserError = UserError;
module.exports.jsonForScript = jsonForScript;
module.exports.ATTACH_TYPES = ATTACH_TYPES;
module.exports.ATTACH_MAX = ATTACH_MAX;
module.exports.fileSize = fileSize;
module.exports.isImage = isImage;
module.exports.customerSheet = customerSheet;
