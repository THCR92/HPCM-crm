// Reorder suggestions, the purchasing dashboard's numbers and supplier performance (Tyler 2026-12-23).
//
// For each coil spec (color, gauge, width; color already means one supplier and paint system) and
// each supply:
//   on hand      in stock now (quarantine not counted)
//   reserved     promised to orders from what's on hand
//   available    on hand less reserved
//   incoming     on approved POs not yet received (coil on the way), and what of it is promised
//   short        what orders need that nothing covers yet
//   projected    available + free incoming - short   (each need counted once)
//   usage        what production used over the chosen 30/60/90/365 days, leaving out any single
//                order over the "one-off" size, times the month's seasonal factor
// then the reorder point (usage over the lead time + safety, at least the minimum), days left,
// when it runs out, when to order and how much (up to the maximum, at least the minimum buy,
// rounded up to the buying increment), at the preferred supplier's price.
const DAY = 86400000;
const ON_HAND = "('received', 'in_stock', 'on_machine')";
const r1 = (n) => Math.round(Number(n) * 10) / 10;
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const num = (v) => (v === null || v === undefined ? null : Number(v));

function plan(x, s, { today = new Date(), defaultDays = 90, defaultLead = 14 } = {}) {
  const days = (s && s.usage_days) || defaultDays;
  const season = s && s.season && s.season.length === 12 ? Number(s.season[today.getMonth()]) || 1 : 1;
  const daily = (Number(x.usage) / days) * season;
  const lead = num(s && s.lead_time_days) ?? num(x.supplier_lead) ?? defaultLead;
  const safety = num(s && s.safety_qty) ?? 0;
  const available = r1(Number(x.on_hand) - Number(x.reserved));
  const freeIncoming = r1(Number(x.incoming) - Number(x.incoming_reserved));
  const projected = r1(available + freeIncoming - Number(x.short));
  const point = r1(Math.max(num(s && s.min_qty) ?? 0, daily * lead + safety));
  let target = num(s && s.max_qty) ?? r1(point + daily * lead);
  if (target < point) target = point;
  let qty = projected < point || Number(x.short) > 0 ? Math.max(0, target - projected) : 0;
  if (qty > 0 && num(s && s.order_min)) qty = Math.max(qty, Number(s.order_min));
  if (qty > 0 && num(s && s.order_increment) > 0) qty = Math.ceil(qty / Number(s.order_increment) - 1e-9) * Number(s.order_increment);
  qty = r1(qty);
  const daysLeft = daily > 0 ? Math.max(0, projected / daily) : null;
  const orderBy = daily > 0 ? new Date(today.getTime() + Math.max(0, (projected - point) / daily - 0) * DAY) : (qty > 0 ? today : null);
  return {
    ...x, setting: s || null, usage_days: days, season, daily: r2(daily), lead, safety, available, free_incoming: freeIncoming, projected,
    reorder_point: point, target, days_left: daysLeft === null ? null : Math.floor(daysLeft),
    runs_out: daysLeft === null ? null : iso(today.getTime() + daysLeft * DAY), order_by: orderBy ? iso(orderBy) : null,
    recommend: qty, est_cost: x.unit_cost !== null && x.unit_cost !== undefined ? r2(qty * Number(x.unit_cost)) : null,
    below: projected < point || Number(x.short) > 0,
  };
}

// Usage in the window, per spec, leaving out one-off orders: [{ key, order_id, used }].
function usageBy(rows, settingsByKey) {
  const out = new Map();
  for (const r of rows) {
    const s = settingsByKey.get(r.key);
    const cap = s && s.ignore_order_over !== null ? Number(s.ignore_order_over) : null;
    if (cap !== null && r.order_id && Number(r.used) > cap) continue;
    out.set(r.key, (out.get(r.key) || 0) + Number(r.used));
  }
  return out;
}

const coilKey = (c, g, w) => `${c}|${g}|${Number(w).toFixed(3)}`;

async function coilPlans(db, { today = new Date() } = {}) {
  const { rows: [st] } = await db.query("SELECT value FROM app_settings WHERE key = 'purchasing_usage_days'");
  const defaultDays = [30, 60, 90, 365].includes(Number(st && st.value)) ? Number(st.value) : 90;
  const { rows: settings } = await db.query("SELECT * FROM reorder_settings WHERE kind = 'coil'");
  const sBy = new Map(settings.map((s) => [coilKey(s.color_id, s.gauge_id, s.width_in), s]));
  const { rows: specs } = await db.query(`
    WITH s AS (
      SELECT color_id, gauge_id, round(width_in, 3) AS width_in FROM coils WHERE status IN ${ON_HAND} OR status::text = 'quarantine'
      UNION SELECT color_id, gauge_id, round(width_in, 3) FROM coil_incoming WHERE status = 'open'
      UNION SELECT n.color_id, n.gauge_id, round(n.width_in, 3) FROM coil_line_needs n JOIN orders o USING (order_id)
        WHERE n.short_lf > 0 AND o.status IN ('confirmed', 'in_production') AND n.color_id IS NOT NULL
      UNION SELECT color_id, gauge_id, round(width_in, 3) FROM reorder_settings WHERE kind = 'coil' AND active
      UNION SELECT c.color_id, c.gauge_id, round(c.width_in, 3) FROM production_runs pr JOIN coils c USING (coil_id)
        WHERE pr.run_at > now() - interval '365 days')
    SELECT s.*, col.label AS color_label, col.supplier_id AS color_supplier_id, sup.name AS color_supplier, g.gauge,
      COALESCE((SELECT sum(current_lf) FROM coils c WHERE c.color_id = s.color_id AND c.gauge_id = s.gauge_id AND round(c.width_in, 3) = s.width_in
        AND c.status IN ${ON_HAND}), 0) AS on_hand,
      COALESCE((SELECT sum(current_lf) FROM coils c WHERE c.color_id = s.color_id AND c.gauge_id = s.gauge_id AND round(c.width_in, 3) = s.width_in
        AND c.status::text = 'quarantine'), 0) AS quarantine,
      COALESCE((SELECT sum(r.lf - r.consumed_lf) FROM coil_reservations r JOIN coils c USING (coil_id) WHERE r.status = 'active'
        AND c.color_id = s.color_id AND c.gauge_id = s.gauge_id AND round(c.width_in, 3) = s.width_in AND c.status IN ${ON_HAND}), 0) AS reserved,
      COALESCE((SELECT sum(i.lf) FROM coil_incoming i WHERE i.status = 'open' AND i.color_id = s.color_id AND i.gauge_id = s.gauge_id
        AND round(i.width_in, 3) = s.width_in), 0) AS incoming,
      COALESCE((SELECT sum(r.lf - r.consumed_lf) FROM coil_reservations r JOIN coil_incoming i USING (incoming_id) WHERE r.status = 'active'
        AND i.status = 'open' AND i.color_id = s.color_id AND i.gauge_id = s.gauge_id AND round(i.width_in, 3) = s.width_in), 0) AS incoming_reserved,
      (SELECT min(i.expected_on) FROM coil_incoming i WHERE i.status = 'open' AND i.color_id = s.color_id AND i.gauge_id = s.gauge_id
        AND round(i.width_in, 3) = s.width_in) AS next_arrival,
      COALESCE((SELECT sum(n.short_lf) FROM coil_line_needs n JOIN orders o USING (order_id) WHERE o.status IN ('confirmed', 'in_production')
        AND n.color_id = s.color_id AND n.gauge_id = s.gauge_id AND round(n.width_in, 3) = s.width_in), 0) AS short,
      COALESCE((SELECT sum(CASE WHEN l.uom = 'lf' THEN l.backordered_qty ELSE 0 END) FROM purchase_order_lines l JOIN purchase_orders po USING (po_id)
        WHERE po.status IN ('approved', 'sent', 'acknowledged', 'in_transit', 'partial') AND l.color_id = s.color_id AND l.gauge_id = s.gauge_id
        AND round(l.width_in, 3) = s.width_in), 0) AS backordered,
      (SELECT max(pr.run_at) FROM production_runs pr JOIN coils c USING (coil_id) WHERE c.color_id = s.color_id AND c.gauge_id = s.gauge_id
        AND round(c.width_in, 3) = s.width_in) AS last_used,
      (SELECT min(c.received_on) FROM coils c WHERE c.color_id = s.color_id AND c.gauge_id = s.gauge_id AND round(c.width_in, 3) = s.width_in
        AND c.status IN ${ON_HAND}) AS oldest,
      (SELECT sum(c.current_lf * c.cost_per_lf) FROM coils c WHERE c.color_id = s.color_id AND c.gauge_id = s.gauge_id AND round(c.width_in, 3) = s.width_in
        AND c.status IN ${ON_HAND}) AS value,
      (SELECT c.cost_per_lf FROM coils c WHERE c.color_id = s.color_id AND c.gauge_id = s.gauge_id AND round(c.width_in, 3) = s.width_in
        AND c.cost_per_lf IS NOT NULL ORDER BY c.received_on DESC NULLS LAST, c.coil_id DESC LIMIT 1) AS last_cost
    FROM s JOIN v_colors col ON col.color_id = s.color_id JOIN gauges g ON g.gauge_id = s.gauge_id
      LEFT JOIN suppliers sup ON sup.supplier_id = col.supplier_id`);
  // Usage per order over the longest window anyone asked for; filtered per spec below.
  const { rows: used } = await db.query(`
    SELECT c.color_id, c.gauge_id, round(c.width_in, 3) AS width_in, oi.order_id, pr.run_at, sum(pr.lf_used) AS used
    FROM production_runs pr JOIN coils c USING (coil_id) LEFT JOIN order_items oi USING (order_item_id)
    WHERE pr.run_at > now() - interval '365 days' GROUP BY 1, 2, 3, 4, 5`);
  const { rows: items } = await db.query(`SELECT si.*, s.name AS supplier_name, s.lead_time_days AS supplier_lead FROM supplier_items si
    JOIN suppliers s USING (supplier_id) WHERE si.active AND s.active AND si.kind IN ('coil', 'slit_coil') AND si.uom = 'lf'`);
  return specs.map((x) => {
    const key = coilKey(x.color_id, x.gauge_id, x.width_in);
    const s = sBy.get(key);
    const days = (s && s.usage_days) || defaultDays;
    const since = today.getTime() - days * DAY;
    const perOrder = new Map();
    for (const u of used) {
      if (coilKey(u.color_id, u.gauge_id, u.width_in) !== key || new Date(u.run_at).getTime() < since) continue;
      const k = u.order_id || `none-${u.run_at}`;
      perOrder.set(k, (perOrder.get(k) || 0) + Number(u.used));
    }
    const cap = s && s.ignore_order_over !== null && s.ignore_order_over !== undefined ? Number(s.ignore_order_over) : null;
    let usage = 0;
    let oneOffs = 0;
    for (const [k, v] of perOrder) {
      if (cap !== null && !String(k).startsWith('none-') && v > cap) { oneOffs += v; continue; }
      usage += v;
    }
    const preferred = s && s.preferred_supplier_id ? s.preferred_supplier_id : x.color_supplier_id;
    const item = items.find((i) => i.supplier_id === preferred && i.color_id === x.color_id && Number(i.gauge_id) === Number(x.gauge_id)
      && Math.abs(Number(i.width_in) - Number(x.width_in)) < 0.01) || null;
    return plan({
      kind: 'coil', key, color_id: x.color_id, gauge_id: x.gauge_id, width_in: Number(x.width_in), color_label: x.color_label, gauge: x.gauge,
      label: `${x.color_label} · ${x.gauge} ga · ${Number(x.width_in)}"`, uom: 'lf',
      on_hand: r1(x.on_hand), quarantine: r1(x.quarantine), reserved: r1(x.reserved), incoming: r1(x.incoming), incoming_reserved: r1(x.incoming_reserved),
      next_arrival: x.next_arrival, short: r1(x.short), backordered: r1(x.backordered), usage: r1(usage), one_offs: r1(oneOffs),
      last_used: x.last_used, oldest: x.oldest, value: x.value === null ? null : r2(x.value),
      supplier_id: preferred, supplier_item_id: item ? item.supplier_item_id : null,
      supplier_lead: item && item.lead_time_days !== null ? item.lead_time_days : item ? item.supplier_lead : null,
      unit_cost: item && item.unit_cost !== null ? Number(item.unit_cost) : x.last_cost !== null ? Number(x.last_cost) : null,
    }, s, { today, defaultDays });
  });
}

async function supplyPlans(db, { today = new Date() } = {}) {
  const { rows: [st] } = await db.query("SELECT value FROM app_settings WHERE key = 'purchasing_usage_days'");
  const defaultDays = [30, 60, 90, 365].includes(Number(st && st.value)) ? Number(st.value) : 90;
  const { LINE_QTY } = require('./supplies');
  const { rows } = await db.query(`
    SELECT ss.*, p.name AS product_name, p.pricing_unit, col.label AS color_label,
      rs.setting_id,
      COALESCE((SELECT sum(${LINE_QTY}) FROM order_items oi JOIN orders o USING (order_id)
        WHERE oi.product_id = ss.product_id AND (ss.color_id IS NULL OR oi.color_id = ss.color_id)
          AND o.status IN ('confirmed', 'in_production', 'ready')), 0) AS open_demand,
      COALESCE((SELECT sum(l.qty - l.received_qty) FROM purchase_order_lines l JOIN purchase_orders po USING (po_id)
        WHERE po.status IN ('approved', 'sent', 'acknowledged', 'in_transit', 'partial') AND NOT l.short_closed AND l.product_id = ss.product_id
          AND (ss.color_id IS NULL OR l.color_id = ss.color_id) AND l.qty > l.received_qty), 0) AS incoming,
      (SELECT min(COALESCE(l.expected_on, po.expected_on)) FROM purchase_order_lines l JOIN purchase_orders po USING (po_id)
        WHERE po.status IN ('approved', 'sent', 'acknowledged', 'in_transit', 'partial') AND NOT l.short_closed AND l.product_id = ss.product_id
          AND (ss.color_id IS NULL OR l.color_id = ss.color_id) AND l.qty > l.received_qty) AS next_arrival,
      COALESCE((SELECT sum(l.backordered_qty) FROM purchase_order_lines l JOIN purchase_orders po USING (po_id)
        WHERE po.status IN ('approved', 'sent', 'acknowledged', 'in_transit', 'partial') AND l.product_id = ss.product_id
          AND (ss.color_id IS NULL OR l.color_id = ss.color_id)), 0) AS backordered,
      (SELECT max(t.occurred_at) FROM supply_transactions t WHERE t.supply_id = ss.supply_id AND t.txn_type = 'order') AS last_used
    FROM supply_stock ss JOIN products p USING (product_id) LEFT JOIN v_colors col ON col.color_id = ss.color_id
      LEFT JOIN reorder_settings rs ON rs.kind = 'supply' AND rs.supply_id = ss.supply_id`);
  const { rows: settings } = await db.query("SELECT * FROM reorder_settings WHERE kind = 'supply'");
  const sBy = new Map(settings.map((s) => [s.supply_id, s]));
  const { rows: used } = await db.query(`SELECT supply_id, order_id, occurred_at, -qty_delta AS used FROM supply_transactions
    WHERE txn_type = 'order' AND qty_delta < 0 AND occurred_at > now() - interval '365 days'`);
  const { rows: items } = await db.query(`SELECT si.*, s.lead_time_days AS supplier_lead FROM supplier_items si JOIN suppliers s USING (supplier_id)
    WHERE si.active AND s.active AND si.product_id IS NOT NULL`);
  return rows.map((x) => {
    const s = sBy.get(x.supply_id) || (x.reorder_at !== null ? { min_qty: x.reorder_at } : null);
    const days = (s && s.usage_days) || defaultDays;
    const since = today.getTime() - days * DAY;
    const cap = s && s.ignore_order_over !== null && s.ignore_order_over !== undefined ? Number(s.ignore_order_over) : null;
    const perOrder = new Map();
    for (const u of used) {
      if (u.supply_id !== x.supply_id || new Date(u.occurred_at).getTime() < since) continue;
      const k = u.order_id || `none-${u.occurred_at}`;
      perOrder.set(k, (perOrder.get(k) || 0) + Number(u.used));
    }
    let usage = 0;
    let oneOffs = 0;
    for (const [k, v] of perOrder) {
      if (cap !== null && !String(k).startsWith('none-') && v > cap) { oneOffs += v; continue; }
      usage += v;
    }
    const preferred = (s && s.preferred_supplier_id) || null;
    const item = items.find((i) => i.product_id === x.product_id && (!preferred || i.supplier_id === preferred)
      && (x.color_id === null || i.color_id === null || i.color_id === x.color_id)) || null;
    return plan({
      kind: 'supply', key: `s${x.supply_id}`, supply_id: x.supply_id, product_id: x.product_id, color_id: x.color_id,
      label: `${x.product_name}${x.color_label ? ` · ${x.color_label}` : ''}`, uom: { bag: 'bag', roll: 'roll' }[x.pricing_unit] || 'ea',
      on_hand: Number(x.qty_on_hand), quarantine: 0, reserved: Number(x.open_demand), incoming: Number(x.incoming), incoming_reserved: 0,
      next_arrival: x.next_arrival, short: 0, backordered: Number(x.backordered), usage, one_offs: oneOffs, last_used: x.last_used, oldest: null,
      value: x.avg_cost !== null ? r2(Number(x.qty_on_hand) * Number(x.avg_cost)) : null,
      supplier_id: preferred || (item ? item.supplier_id : null), supplier_item_id: item ? item.supplier_item_id : null,
      supplier_lead: item ? (item.lead_time_days ?? item.supplier_lead) : null,
      unit_cost: item && item.unit_cost !== null ? Number(item.unit_cost) : x.avg_cost !== null ? Number(x.avg_cost) : null,
    }, s, { today, defaultDays });
  });
}

// Supplier performance from POs and receipts.
async function supplierPerformance(db, supplierId = null) {
  const { rows } = await db.query(`
    WITH pos AS (
      SELECT po.*, (SELECT sum(l.qty * l.unit_cost) FROM purchase_order_lines l WHERE l.po_id = po.po_id) AS material,
        (SELECT sum(c.amount) FROM purchase_order_charges c WHERE c.po_id = po.po_id) AS charges,
        (SELECT sum(c.amount) FROM purchase_order_charges c WHERE c.po_id = po.po_id AND c.kind IN ('freight', 'fuel')) AS freight,
        (SELECT min(r.received_on) FROM po_receipts r WHERE r.po_id = po.po_id) AS first_in
      FROM purchase_orders po WHERE po.status NOT IN ('draft', 'awaiting_approval', 'cancelled') AND ($1::int IS NULL OR po.supplier_id = $1)),
    rl AS (
      SELECT po.supplier_id, rl.*, r.received_on, COALESCE(l.expected_on, po.expected_on) AS due, l.kind
      FROM po_receipt_lines rl JOIN po_receipts r USING (receipt_id) JOIN purchase_order_lines l USING (po_line_id) JOIN purchase_orders po ON po.po_id = l.po_id
      WHERE ($1::int IS NULL OR po.supplier_id = $1))
    SELECT s.supplier_id, s.name,
      (SELECT count(*) FROM pos WHERE pos.supplier_id = s.supplier_id)::int AS pos,
      (SELECT sum(material + COALESCE(charges, 0)) FROM pos WHERE pos.supplier_id = s.supplier_id) AS total,
      (SELECT sum(freight) FROM pos WHERE pos.supplier_id = s.supplier_id) AS freight,
      (SELECT avg(first_in - COALESCE(sent_at, approved_at)::date) FROM pos WHERE pos.supplier_id = s.supplier_id AND first_in IS NOT NULL) AS lead_days,
      (SELECT count(*) FROM rl WHERE rl.supplier_id = s.supplier_id)::int AS receipt_lines,
      (SELECT count(*) FILTER (WHERE due IS NOT NULL AND received_on <= due) FROM rl WHERE rl.supplier_id = s.supplier_id)::int AS on_time,
      (SELECT count(*) FILTER (WHERE due IS NOT NULL) FROM rl WHERE rl.supplier_id = s.supplier_id)::int AS with_due,
      (SELECT count(*) FILTER (WHERE damaged) FROM rl WHERE rl.supplier_id = s.supplier_id)::int AS damaged,
      (SELECT count(*) FILTER (WHERE discrepancy IS NOT NULL OR rejected_at IS NOT NULL) FROM rl WHERE rl.supplier_id = s.supplier_id)::int AS discrepancies,
      (SELECT sum(landed_unit_cost * qty) / NULLIF(sum(lf), 0) FROM rl WHERE rl.supplier_id = s.supplier_id AND kind IN ('coil', 'slit_coil')) AS landed_per_lf
    FROM suppliers s WHERE ($1::int IS NULL OR s.supplier_id = $1)
      AND ($1::int IS NOT NULL OR EXISTS (SELECT 1 FROM pos WHERE pos.supplier_id = s.supplier_id))
    ORDER BY s.name`, [supplierId]);
  return rows.map((r) => ({
    ...r, total: r.total === null ? 0 : r2(r.total), freight: r.freight === null ? 0 : r2(r.freight),
    lead_days: r.lead_days === null ? null : r1(r.lead_days),
    on_time_pct: r.with_due ? Math.round((r.on_time / r.with_due) * 100) : null,
    damage_pct: r.receipt_lines ? Math.round((r.damaged / r.receipt_lines) * 100) : null,
    discrepancy_pct: r.receipt_lines ? Math.round((r.discrepancies / r.receipt_lines) * 100) : null,
    landed_per_lf: r.landed_per_lf === null ? null : Math.round(Number(r.landed_per_lf) * 10000) / 10000,
  }));
}

module.exports = { plan, coilPlans, supplyPlans, supplierPerformance, coilKey, usageBy };
