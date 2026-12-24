// Cut-sheet order form. Reads window.ORDER_FORM = { order, products, colors, customers }
// and posts the whole order back as JSON. The customer portal uses it too, with
// `portal` = { prices, totals, action }: the customer is fixed, prices come from the
// price list (read-only, or hidden), and shop-only fields are left out. Billable sq ft / LF are previewed
// here with the same rules the database uses; the database is the final word.
(function () {
  const {
    order, products, colors, customers, screw_rules: screwRules = [],
    portal = null, setup_fee: setupFee = 0,
  } = window.ORDER_FORM;
  const root = document.getElementById('order-form');
  const productById = new Map(products.map((p) => [p.id, p]));
  const colorById = new Map(colors.map((c) => [c.id, c]));

  const AREAS = { roof: 'Roof', wall: 'Wall', trim: 'Trim', other: 'Other' };
  const UNIT = { sqft: 'sq ft', lf: 'LF', each: 'ea', bag: 'bag', roll: 'roll' };
  const CATEGORY = {
    panel: 'Panels', custom_trim: 'Custom trim', trim: 'Trims & specialty cuts', flat_sheet: 'Flat sheet',
    downspout: 'Gutter Supplies', boot: 'Boots', jack: 'Jacks', fastener: 'Screws', accessory: 'Accessories', service: 'Services & tool rentals',
  };

  // ---------------------------------------------------------------- helpers
  const esc = (v) => (v === null || v === undefined ? '' : String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  const round4 = (n) => Math.round((n + Number.EPSILON) * 10000) / 10000;
  const money = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const fmt = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

  // "6", "6.5", "6 1/2", "6-1/2", "1/2" -> inches; '' -> 0; junk -> NaN
  function parseInches(s) {
    s = String(s || '').trim().replace(/"$/, '');
    if (s === '') return 0;
    const m = s.match(/^(\d+(?:\.\d+)?)?(?:\s*[-\s]\s*)?(?:(\d+)\/(\d+))?$/);
    if (!m || (!m[1] && !m[2])) return NaN;
    return (m[1] ? Number(m[1]) : 0) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
  }
  // 6.5 -> "6 1/2"
  function inchesText(inch) {
    const whole = Math.floor(inch + 1e-9);
    let sixteenths = Math.round((inch - whole) * 16);
    if (sixteenths === 0) return String(whole);
    let den = 16;
    while (sixteenths % 2 === 0) { sixteenths /= 2; den /= 2; }
    return `${whole ? `${whole} ` : ''}${sixteenths}/${den}`;
  }

  // ------------------------------------------------------------------ state
  const newKey = () => `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  // 'Top 30" x 24", sides 6"' back into its three boxes.
  const dimsOf = (d) => {
    const m = String(d || '').match(/Top ([\d.]+)" x ([\d.]+)", sides ([\d.]+)"/);
    return m ? { top_l: m[1], top_w: m[2], side_h: m[3] } : { top_l: '', top_w: '', side_h: '' };
  };
  const toRow = (it) => {
    const len = it.length_in === null || it.length_in === undefined ? null : Number(it.length_in);
    return {
      ckey: newKey(),
      // Drawings already on the line, and files picked here to upload when it's saved.
      saved_files: it.order_item_id ? (it.attachments || []).filter((a) => !portal || a.from_customer).map((a) => ({
        name: a.filename,
        image: /^image\//.test(a.content_type),
        url: portal ? `/portal/orders/${order.order_id}/files/${a.attachment_id}` : `/orders/${order.order_id}/attachments/${a.attachment_id}`,
      })) : [],
      files: [],
      order_item_id: it.order_item_id || null,
      product_id: it.product_id || null,
      lastProduct: it.product_id || null,
      color_id: it.color_id || null,
      pieces: it.pieces ?? '',
      ft: len === null ? '' : String(Math.floor(len / 12)),
      inch: len === null ? '' : inchesText(len - Math.floor(len / 12) * 12),
      width_in: it.width_in ?? '',
      unit_price: it.unit_price ?? '',
      description: it.description || '',
      screw_option: it.screw_option || '',
      rib: it.rib || '',
      pitch1: (it.pitch || '').split(' to ')[0].replace(':12', ''),
      pitch2: ((it.pitch || '').split(' to ')[1] || '').replace(':12', ''),
      ...dimsOf(it.dims),
    };
  };
  const autoSection = (order.sections || []).find((s) => s.is_auto && s.label !== 'Closures');
  const closureSection = (order.sections || []).find((s) => s.is_auto && s.label === 'Closures');
  const state = {
    header: { ...order },
    // The automatic Screws section isn't edited by hand; it's figured from the panels.
    sections: [
      ...(order.sections || []).filter((s) => !s.is_auto).map((s) => ({
        section_id: s.section_id || null, area: s.area, label: s.label || '',
        items: (s.items || []).map(toRow),
      })),
      // Lines added by hand under the automatic Screws and Closures (shown in those boxes).
      ...['Screws', 'Closures'].map((extra) => {
        const auto = extra === 'Screws' ? autoSection : closureSection;
        return { extra, area: 'other', label: extra, items: auto ? (auto.items || []).filter((i) => i.is_added).map(toRow) : [] };
      }),
    ],
    screwSectionId: autoSection ? autoSection.section_id : null,
    closureSectionId: closureSection ? closureSection.section_id : null,
    screws: { lines: [], missing: [] },
    closures: { lines: [], missing: [] },
  };
  delete state.header.sections;
  // Opening an older order that already has screws typed in: leave them alone.
  if (state.header.auto_screws === undefined) state.header.auto_screws = false;
  if (!state.header.closures) state.header.closures = 'none';
  state.header.closure_qty = { ...(state.header.closure_qty || {}) };
  const extraOf = (name) => state.sections.findIndex((s) => s.extra === name);
  let dirty = false;

  function lengthIn(row) {
    if (row.ft === '' && row.inch === '') return null;
    const ft = row.ft === '' ? 0 : Number(row.ft);
    const inch = parseInches(row.inch);
    if (!Number.isFinite(ft) || ft < 0 || !Number.isFinite(inch)) return NaN;
    return ft * 12 + inch;
  }

  // The customer's type premium (Price list page): a percent on list prices (Tyler 2026-11-11).
  // A pricing agreement for this item, or its category, replaces the premium (Tyler 2026-12-22).
  function premiumPct(customerId = state.header.customer_id, product = null) {
    const c = customers.find((x) => x.id === Number(customerId));
    if (!c) return 0;
    const deals = c.agreements || [];
    if (product) {
      const own = deals.find((a) => a.product_id && Number(a.product_id) === Number(product.id));
      if (own) return Number(own.pct) || 0;
      const cat = deals.find((a) => a.category && a.category === product.category);
      if (cat) return Number(cat.pct) || 0;
    }
    return Number(c.premium) || 0;
  }
  const withPremium = (price, pct) => (price === '' || price === null || price === undefined ? price
    : Math.round(Number(price) * (1 + (Number(pct) || 0) / 100) * 100) / 100);
  // Products and screw rules with the premium in their prices, for the figured screws and closures.
  let pricedCache = { key: null };
  function priced() {
    const key = String(state.header.customer_id || '');
    if (pricedCache.key !== key) {
      const pctOf = (id) => premiumPct(undefined, productById.get(Number(id)) || null);
      pricedCache = {
        key,
        products: new Map([...productById].map(([k, p]) => [k, { ...p, price: withPremium(p.price, pctOf(k)) }])),
        rules: screwRules.map((r) => ({ ...r, price: withPremium(r.price, pctOf(r.product_id)) })),
      };
    }
    return pricedCache;
  }

  // Price of one piece: list price with the color premium and the customer's premium; trim
  // at its flat width (26 ga $3.40 per flat inch; see public/trim-price.js).
  function listPrice(product, colorId, width, pct = premiumPct(undefined, product)) {
    // A flat sheet's price comes from its color and gauge (finish included), not a premium.
    const flat = product && product.category === 'flat_sheet' && colorId && colorById.get(colorId)
      && colorById.get(colorId).flat && colorById.get(colorId).flat[Number(product.gauge)];
    if (flat) return withPremium(Number(flat), pct).toFixed(2);
    const up = colorId && !(product && product.no_color) && colorById.get(colorId) ? Number(colorById.get(colorId).upcharge) : 0;
    const price = window.TrimPrice.piecePrice(product, width, up);
    return price === null ? '' : withPremium(price, pct).toFixed(2);
  }
  let pricedFor = state.header.customer_id;

  // Mirrors order_items.billable_qty in the database.
  function compute(row) {
    const p = productById.get(Number(row.product_id));
    const pieces = Number(row.pieces);
    const len = lengthIn(row);
    const width = Number(row.width_in);
    const price = Number(row.unit_price);
    if (!p || !(pieces > 0)) return { qty: 0, amount: 0, unit: p ? p.unit : null };
    let qty;
    if (p.unit === 'sqft') qty = len > 0 && width > 0 ? round2((pieces * len * width) / 144) : 0;
    else if (p.unit === 'lf') qty = len > 0 ? round2((pieces * len) / 12) : 0;
    // Each-priced pieces cut to a length are billed in standard lengths (6 @ 12' = 7.2 x 10');
    // the width is already in the piece price.
    else qty = round4(pieces * (p.standard_length_in && len > 0 ? len / p.standard_length_in : 1));
    const per = p.unit === 'each' && p.standard_length_in && len > 0 ? Number(p.standard_length_in) : null;
    const perW = null;
    const tooLong = !!(p.max_length_in && len > Number(p.max_length_in));
    return { qty, amount: row.unit_price === '' ? 0 : round2(qty * price), unit: p.unit, per, perWidth: perW, tooLong };
  }

  // ----------------------------------------------------------------- discount
  function discountKind() {
    const h = state.header;
    return h.discount_kind || (h.discount_pct !== null && h.discount_pct !== undefined && h.discount_pct !== '' ? 'pct' : 'amount');
  }
  function syncDiscount(t) {
    const h = state.header;
    const box = root.querySelector('[data-h="discount_input"]');
    h.discount_input = box ? box.value : '';
    if (box) { if (discountKind() === 'pct') box.max = '100'; else box.removeAttribute('max'); }
    if (discountKind() === 'pct') { h.discount_pct = h.discount_input; }
    else { h.discount_pct = ''; h.discount_amount = h.discount_input; }
  }

  // ----------------------------------------------------------------- render
  // Standing seam by profile (Tyler 2026-12-01): snap lock and mechanical seam get their own groups.
  const SEAM_GROUP = { snap_lock: 'Standing seam: snap lock', mechanical: 'Standing seam: mechanical' };
  function productOptions(selected) {
    const groups = {};
    // One entry per item; its gauges are picked in the Gauge box (Tyler 2026-12-02).
    const sel = productById.get(Number(selected));
    for (const p of products) {
      const fam = familyOf(p);
      if (fam.length > 1 && p !== (sel && familyOf(sel) === fam ? sel : fam.main)) continue;
      (groups[p.seam_type ? `seam_${p.seam_type}` : p.category] ||= []).push(p);
    }
    const label = (k) => (k.startsWith('seam_') ? SEAM_GROUP[k.slice(5)] : k === 'panel' ? 'Other panels' : CATEGORY[k] || k);
    const keys = Object.keys(groups);
    const at = keys.indexOf('panel') >= 0 ? keys.indexOf('panel') : 0;
    const seams = keys.filter((k) => k.startsWith('seam_')).sort((a, b) => (a === 'seam_snap_lock' ? -1 : b === 'seam_snap_lock' ? 1 : 0));
    const rest = keys.filter((k) => !k.startsWith('seam_'));
    const order = [...rest.slice(0, at), ...seams, ...rest.slice(at)];
    return `<option value="">Pick a product…</option>${order.map((cat) => [cat, groups[cat]]).map(([cat, list]) =>
      `<optgroup label="${esc(label(cat))}">${list.map((p) =>
        `<option value="${p.id}" ${p.id === Number(selected) ? 'selected' : ''}>${esc(familyOf(p).length > 1 ? familyName(p) : p.name)}</option>`).join('')}</optgroup>`).join('')}`;
  }
  // The gauge a line's color has to come in: the product's gauge; trim with no gauge is 26 ga.
  const lineGauge = (p) => (!p ? null : Number(p.gauge) || (['trim', 'custom_trim'].includes(p.category) ? 26 : null));
  // Items that differ only by gauge ("Tuff Rib Panel 26 GA", "... 29 GA") are one item with a
  // Gauge box (Tyler 2026-12-02). Each gauge stays its own product with its own price.
  const GA_RE = /\s*\b(\d{2})\s*GA\b\.?/i;
  const METAL = ['panel', 'trim', 'custom_trim', 'downspout', 'flat_sheet'];
  const familyName = (p) => (METAL.includes(p.category) ? p.name.replace(GA_RE, ' ').replace(/\s{2,}/g, ' ').trim() : p.name);
  const gaugeOf = (p) => (!METAL.includes(p.category) ? null
    : Number(p.gauge) || (GA_RE.exec(p.name) ? Number(GA_RE.exec(p.name)[1]) : lineGauge(p)));
  let famCache = null;
  function familyOf(p) {
    if (!famCache || famCache.list !== products) {
      const byKey = new Map();
      for (const x of products) {
        const k = METAL.includes(x.category) ? `${x.category}|${familyName(x).toLowerCase()}` : `id|${x.id}`;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(x);
      }
      const map = new Map();
      for (const fam of byKey.values()) {
        fam.sort((a, b) => (gaugeOf(a) || 99) - (gaugeOf(b) || 99));
        fam.main = fam.find((x) => gaugeOf(x) === 26) || fam[0];
        for (const x of fam) map.set(x.id, fam);
      }
      famCache = { list: products, map };
    }
    return famCache.map.get(p.id) || Object.assign([p], { main: p });
  }
  function gaugeHtml(p) {
    if (!p) return '';
    const fam = familyOf(p);
    if (fam.length > 1) {
      return `<select data-f="gauge_pick" class="gauge-pick" aria-label="Gauge">${fam.map((x) =>
        `<option value="${x.id}" ${x.id === p.id ? 'selected' : ''}>${gaugeOf(x) ? `${gaugeOf(x)} ga` : esc(x.name)}</option>`).join('')}</select>`;
    }
    return gaugeOf(p) ? `<span class="muted small gauge-one">${gaugeOf(p)} ga</span>` : '';
  }
  const madeIn = (c, gauge) => !gauge || !c.gauges || !c.gauges.length || c.gauges.map(Number).includes(gauge);

  // Grouped by supplier: the same color name from two suppliers is a different color. Only the
  // colors stocked in the line's gauge are offered (Tyler 2026-11-05); a color already on the line stays.
  function colorOptions(selected, p) {
    const gauge = lineGauge(p);
    const groups = new Map();
    for (const c of colors) {
      if (!madeIn(c, gauge) && c.id !== Number(selected)) continue;
      const key = c.supplier || 'No supplier';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    const opt = (c) => `<option value="${c.id}" ${c.id === Number(selected) ? 'selected' : ''}>${esc(c.name)}${
      c.finish && c.finish !== 'smooth' ? ` (${c.finish_label})` : ''}${Number(c.upcharge) ? ` +${Number(c.upcharge)}%` : ''}${
      madeIn(c, gauge) ? '' : ` (not stocked in ${gauge} ga)`}</option>`;
    // A line saved with a color that is now hidden still shows it.
    const hidden = selected && !colorById.has(Number(selected)) && order.hidden_colors
      ? order.hidden_colors.filter((c) => c.id === Number(selected)).map(opt).join('') : '';
    return `<option value="">—</option>${hidden}${[...groups].map(([supplier, list]) =>
      `<optgroup label="${esc(supplier)}">${list.map(opt).join('')}</optgroup>`).join('')}`;
  }

  function widthCell(row, p) {
    if (!p) return '';
    if (p.category === 'panel' && p.unit === 'sqft') {
      if (Number(p.cov_min) === Number(p.cov_max)) {
        return `<span class="fixed-width">${Number(p.cov)}" cov.</span>`;
      }
      const coil = Number(p.coil_extra) > 0 && Number(row.width_in) > 0 ? Number(row.width_in) + Number(p.coil_extra) : null;
      return `<input class="w-num" data-f="width_in" type="number" step="0.125" min="${p.cov_min}" max="${p.cov_max}"
                value="${esc(row.width_in)}" title="Coverage width, ${Number(p.cov_min)}–${Number(p.cov_max)} in${Number(p.coil_extra) > 0
                  ? `. Each panel takes its coverage + ${inchesText(Number(p.coil_extra))}" of coil, and is priced by the coil it takes.` : ''}"><span class="unit">" cov.</span>${
                coil ? `<div class="muted small coil-note">uses ${inchesText(coil)}" coil${Number(row.width_in) < 11.375 ? ', remove left guide rod' : ''}</div>` : ''}`;
    }
    if (p.unit === 'each' && (p.girth || p.category === 'trim')) {
      const std = window.TrimPrice.standardWidth(p);
      return `<input class="w-num" data-f="width_in" type="number" step="0.125" min="0.125"
                value="${esc(row.width_in)}" placeholder="${std || 'flat'}"
                title="${p.rate ? `Flat width in inches (coil it takes). Priced at $${Number(p.rate).toFixed(2)} per flat inch.`
                  : std ? `Flat width in inches (coil it takes). The list price is for ${std}&quot; flat; other widths are priced by it.`
                    : 'Flat width in inches (coil it takes).'}"><span class="unit">" flat</span>`;
    }
    if (window.TrimPrice.flatPriced(p)) {
      const word = p.category === 'custom_trim' ? 'girth' : 'flat';
      return `<input class="w-num ${Number(row.width_in) > 0 ? '' : 'missing'}" data-f="width_in" type="number" step="0.125" min="0.125"
                value="${esc(row.width_in)}" placeholder="${word}" title="${p.category === 'custom_trim' ? 'Girth' : 'Flat width'}: flat stretch-out width in inches.${p.rate ? ` Priced at $${Number(p.rate).toFixed(2)} per flat inch per 10' piece.` : ''}"><span class="unit">" ${word}</span>`;
    }
    return '';
  }

  // A choice of screw spacing on the line, e.g. ridge cap every 18" or every 9".
  function screwOptionHtml(row, p) {
    if (!p) return '';
    const { options, usual } = window.Screws.lineOptions(screwRules, p.id, p.category === 'panel' ? p.profile_id : null);
    if (options.length < 2) return '';
    const cur = options.includes(row.screw_option) ? row.screw_option : usual;
    return `<label class="screw-opt">Screws <select data-f="screw_option">${options.map((o) =>
      `<option ${o === cur ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
  }

  // Size of a made-to-fit item like a chimney cap (Tyler 2026-11-19): top length x width, side height.
  function dimsHtml(row, p) {
    if (!p || !p.needs_dims) return '';
    const box = (f, label) => `<input class="pitch-in ${row[f] ? '' : 'missing'}" data-f="${f}" inputmode="decimal" value="${esc(row[f])}"
      aria-label="${label}" placeholder="in.">`;
    return `<label class="pitch-opt">Top ${box('top_l', 'Top length, inches')} x ${box('top_w', 'Top width, inches')}
      Sides ${box('side_h', 'Side height, inches')}"</label>`;
  }

  // Standing seam finish between the seams (Tyler 2026-12-01): flat, bead rib or striations.
  const RIBS = [['flat', 'Flat'], ['bead', 'Bead rib'], ['striation', 'Striations']];
  function ribHtml(row, p) {
    if (!p || !p.has_rib) return '';
    return `<label class="pitch-opt">Finish <select data-f="rib" class="${row.rib ? '' : 'missing'}" aria-label="Panel finish">
      <option value="">Pick…</option>${RIBS.map(([v, l]) => `<option value="${v}" ${row.rib === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select></label>`;
  }

  // Roof pitch for trim bent to it (Tyler 2026-11-12): one pitch, or two for a pitch break.
  function pitchHtml(row, p) {
    if (!p || !p.pitches) return '';
    const box = (f, label) => `<input class="pitch-in ${row[f] ? '' : 'missing'}" data-f="${f}" inputmode="decimal" value="${esc(row[f])}"
      placeholder="4" aria-label="${label}"><span class="unit">:12</span>`;
    return `<label class="pitch-opt">Pitch ${box('pitch1', 'Roof pitch')}${p.pitches === 2 ? ` to ${box('pitch2', 'Second roof pitch')}` : ''}</label>`;
  }

  // A drawing already on the line, shown right there so it can be checked while editing (Tyler 2026-11-12).
  function savedFileHtml(f) {
    if (f.image) {
      return `<a class="line-thumb" href="${esc(f.url)}" target="_blank" rel="noopener" title="Open ${esc(f.name)} full size">
        <img src="${esc(f.url)}" alt="${esc(f.name)}" loading="lazy"></a>`;
    }
    // Drawn into the page by /line-pdfs.js.
    return `<div class="line-drawing"><div class="pdf-pages" data-pdf="${esc(f.url)}" data-name="${esc(f.name)}"></div>
      <a class="small" href="${esc(f.url)}" target="_blank" rel="noopener">📎 ${esc(f.name)} (open full size)</a></div>`;
  }

  // Upload a drawing for the line (Tyler 2026-11-12): a PDF or picture, sent once the quote saves.
  function filesHtml(row, p) {
    const saved = row.saved_files || [];
    const names = [...saved.map((f) => f.name), ...(row.files || []).map((f) => f.name)];
    const odd = p && (p.category === 'trim' || p.category === 'custom_trim' || p.category === 'downspout');
    if (p && (p.needs_dims || p.needs_drawing) && !names.length) {
      return `<div class="line-files">
      <label class="btn small upload-btn" title="Add a PDF or picture (JPG or PNG) for this line">📎 Upload
        <input type="file" data-upload accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" multiple hidden></label>
      <span class="small warn-text">Upload a drawing with the dimensions (needed before it's ordered).</span></div>`;
    }
    return `<div class="line-files">
      <label class="btn small upload-btn" title="Add a PDF or picture (JPG or PNG) for this line">📎 Upload
        <input type="file" data-upload accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" multiple hidden></label>
      ${(row.files || []).map((f) => `<span class="small file-name">📎 ${esc(f.name)} (uploads when you save)</span>`).join('')}
      ${saved.length ? `<div class="line-drawings">${saved.map(savedFileHtml).join('')}</div>` : ''}
      ${odd && !names.length ? '<span class="muted small">Not the standard profile? Upload a drawing with dimensions.</span>' : ''}
    </div>`;
  }

  function rowHtml(row, si, ii) {
    const p = productById.get(Number(row.product_id));
    const needsLength = p && (p.unit === 'sqft' || p.unit === 'lf');
    const lenPlaceholder = p && p.standard_length_in ? `${Math.floor(p.standard_length_in / 12)}` : '';
    const needsPrice = p && row.unit_price === '';
    return `<tr data-s="${si}" data-i="${ii}">
      <td><input class="qty" data-f="pieces" type="number" min="0" step="1" value="${esc(row.pieces)}" aria-label="Quantity"></td>
      <td class="len">
        <input class="ft" data-f="ft" inputmode="numeric" value="${esc(row.ft)}" placeholder="${lenPlaceholder}" aria-label="Feet" ${needsLength ? 'required' : ''}><span class="unit">'</span>
        <input class="in" data-f="inch" value="${esc(row.inch)}" aria-label="Inches"><span class="unit">"</span>
      </td>
      <td><select data-f="product_id" class="product" data-combo data-combo-next="select.color, .qty" aria-label="Item">${productOptions(row.product_id)}</select>${gaugeHtml(p)}
        ${(!p || p.category === 'panel') && !(state.sections[si] && state.sections[si].extra)
          ? '<button type="button" class="linkish small pick-panel" data-act="pick-panel">See panels with pictures</button>' : ''}
        <input class="desc" data-f="description" value="${esc(row.description)}" placeholder="Note (optional)">${ribHtml(row, p)}${pitchHtml(row, p)}${dimsHtml(row, p)}${screwOptionHtml(row, p)}${filesHtml(row, p)}</td>
      <td>${p && p.no_color ? '<span class="muted small">No color</span>'
        : `<select data-f="color_id" class="color" data-combo data-combo-next=".width input, .price" aria-label="Color">${colorOptions(row.color_id, p)}</select>`}</td>
      <td class="width">${widthCell(row, p)}</td>
      <td class="num billed"></td>
      <td class="price-cell"><span class="unit">$</span><input class="price ${needsPrice ? 'missing' : ''}" data-f="unit_price" type="number" step="0.01" min="0"
            value="${esc(row.unit_price)}" placeholder="${p && p.price === null ? 'price' : ''}" aria-label="Unit price" ${portal ? 'readonly tabindex="-1"' : ''}></td>
      <td class="num amount"></td>
      <td><button type="button" class="icon" data-act="remove-row" title="Remove line">✕</button></td>
    </tr>`;
  }

  // "+ Add line" under the automatic Screws or Closures lines.
  function extraHtml(name) {
    const si = extraOf(name);
    const s = state.sections[si];
    return `<fieldset class="extra-lines" data-s="${si}"><span class="section-total" hidden></span>
      ${s.items.length ? `<table class="lines edit">
        <thead><tr><th>Qty</th><th>Length (ft' in")</th><th>Added ${name.toLowerCase()}</th><th>Color</th>
          <th>Width</th><th class="num">Billed</th><th class="price-col">Price</th><th class="num amount-col">Amount</th><th></th></tr></thead>
        <tbody>${s.items.map((row, ii) => rowHtml(row, si, ii)).join('')}</tbody>
      </table>` : ''}
      <button type="button" class="btn small" data-act="add-row">+ Add line</button>
    </fieldset>`;
  }

  function sectionHtml(s, si) {
    return `<fieldset class="section" data-s="${si}">
      <div class="section-head">
        <select data-sf="area">${Object.entries(AREAS).map(([k, v]) =>
          `<option value="${k}" ${k === s.area ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <input data-sf="label" value="${esc(s.label)}" placeholder="Label (optional), e.g. Garage">
        <span class="section-total"></span>
        <button type="button" class="icon" data-act="remove-section" title="Remove section">✕</button>
      </div>
      <table class="lines edit">
        <thead><tr><th>Qty</th><th>Length (ft' in")</th><th>Panel / profile</th><th>Color</th>
          <th>Width</th><th class="num">Billed</th><th class="price-col">Price</th><th class="num amount-col">Amount</th><th></th></tr></thead>
        <tbody>${s.items.map((row, ii) => rowHtml(row, si, ii)).join('')}</tbody>
      </table>
      <button type="button" class="btn small" data-act="add-row">+ Add line</button>
    </fieldset>`;
  }

  // Which of the customer's portal logins it's for (Tyler 2026-11-12). Logins that see
  // The customer's sales rep (Tyler 2026-11-20): typed, with their portal logins and reps used
  // before offered as suggestions. In the portal it's the person writing it unless changed.
  function repField(h) {
    const c = customers.find((x) => x.id === Number(h.customer_id));
    const names = [...new Set([...((c && c.logins) || []).map((l) => l.name), ...((c && c.reps) || [])])];
    return `<label>Sales rep (theirs)<input data-h="sales_rep" list="rep-list" value="${esc(h.sales_rep ?? '')}"
      placeholder="${portal ? 'You, if left blank' : 'e.g. Fred Roberts'}" autocomplete="off">
      <datalist id="rep-list">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist></label>`;
  }

  // everything see it either way; one that sees only its own sees it only if picked here.
  function loginSelect(h) {
    const c = customers.find((x) => x.id === Number(h.customer_id));
    const logins = (c && c.logins) || [];
    if (!logins.length) return '';
    return `<label>Who it's for (customer portal)
      <select data-h="customer_login_id">
        <option value="">Only their logins that see everything</option>
        ${logins.map((l) => `<option value="${l.id}" ${l.id === Number(h.customer_login_id) ? 'selected' : ''}>${esc(l.name)}${
    l.sees_all ? '' : ' (sees only their own)'}</option>`).join('')}
      </select></label>`;
  }

  // Customer quotes: orders sent less than 10 business days before the Need by date aren't
  // guaranteed (Tyler 2026-11-12).
  const RUSH_DAYS = 10;
  function rushDays(needBy) {
    if (!needBy) return Infinity;
    const d = new Date();
    const end = new Date(`${needBy}T12:00:00`);
    d.setHours(12, 0, 0, 0);
    let n = 0;
    while (d < end) { d.setDate(d.getDate() + 1); if (d.getDay() !== 0 && d.getDay() !== 6) n += 1; }
    return n;
  }
  function needByNote(needBy) {
    const days = rushDays(needBy);
    const base = `Please allow at least ${RUSH_DAYS} business days. Orders sent less than ${RUSH_DAYS} business days before the Need by date can't be guaranteed without our approval; call (307) 331-6449 for a rush.`;
    return days < RUSH_DAYS ? `⚠ That's ${days} business day${days === 1 ? '' : 's'} away. ${base}` : base;
  }

  // Delivery and Run on site happen at the job (Tyler 2026-11-12); both are charged by the
  // miles from the shop (Run on site too since 2026-12-01), figured by the server from the address.
  const atJob = (f) => f === 'delivery' || f === 'run_on_site';
  let deliveryNote = '';
  let deliveryAuto = null;
  async function figureDelivery() {
    const h = state.header;
    const note = () => { const el = root.querySelector('#delivery-note'); if (el) el.textContent = deliveryNote; };
    if (!atJob(h.fulfillment)) {
      // Back to pickup: drop a delivery charge we filled in.
      if (deliveryAuto !== null && !h.delivery_charge_manual && Number(h.delivery_charge) === deliveryAuto) setDelivery('');
      deliveryNote = '';
      return note();
    }
    const onSite = h.fulfillment === 'run_on_site';
    if (!String(h.job_address_text || '').trim()) {
      deliveryNote = `${onSite ? 'We\'ll bring the roll former to the job address. ' : ''}Enter the job address to figure the ${onSite ? 'trip' : 'delivery'} charge.`;
      return note();
    }
    deliveryNote = 'Figuring the delivery charge…';
    note();
    try {
      const d = await (await fetch(`${portal ? '/portal' : '/orders'}/delivery-charge?address=${encodeURIComponent(h.job_address_text)}`)).json();
      if (d.charge !== undefined) {
        // Customers see the charge, not the rate schedule (Tyler 2026-12-23).
        deliveryNote = `${onSite ? 'We\'ll bring the roll former to the job address. ' : ''}About ${d.miles} miles from our shop: ${onSite ? 'trip charge, same as delivery,' : 'delivery'} $${d.charge.toFixed(2)}${portal ? '.' : ' ($50 up to 10 miles; farther, $50 plus $0.55 a mile for the round-trip miles past 10).'}`;
        // Staff can change it; a customer's quote always gets the figured charge.
        // A charge the office typed (even $0, waived) stays (finding 6).
        if (portal || (!h.delivery_charge_manual && (!Number(h.delivery_charge) || Number(h.delivery_charge) === deliveryAuto))) setDelivery(d.charge);
        deliveryAuto = d.charge;
      } else deliveryNote = d.error;
    } catch (err) { deliveryNote = 'Couldn\'t figure the delivery charge right now; the office will set it.'; }
    note();
  }
  function setDelivery(v) {
    state.header.delivery_charge = v;
    const input = root.querySelector('[data-h="delivery_charge"]');
    if (input) input.value = v;
    recompute();
  }

  function headerHtml() {
    const h = state.header;
    const field = (name, label, type = 'text', extra = '') =>
      `<label>${label}<input data-h="${name}" type="${type}" value="${esc(h[name] ?? '')}" ${extra}></label>`;
    // An order (not a quote) changes through a change order (Tyler 2026-12-22).
    const changing = !portal && h.order_id && h.status && h.status !== 'quote';
    return `${changing ? `<div class="card change-reason">
      ${h.open_co_no ? `<p class="alert">Change order CO-${h.open_co_no} is already waiting on this order. Saving more line, price or drawing changes
        won't work until it's approved or withdrawn; PO #, notes, contact details and a later Need by still save.</p>` : ''}
      <p class="small">This is an order. Changes to lines, specs, colors, lengths, prices or delivery become a <strong>change order</strong>:
        the order, cut sheet and QuickBooks stay as they are until it's approved. PO #, notes, contact details and a later Need by save straight away.</p>
      <label>Reason for this change${h.status === 'completed' || h.status === 'invoiced' ? '' : ' *'}
        <textarea data-h="change_reason" rows="2" maxlength="1000" placeholder="e.g. customer called: 4 more panels at 12' and color to Charcoal">${esc(h.change_reason || '')}</textarea></label>
    </div>` : ''}<div class="card form-grid">
      ${portal ? `<div class="span2"><span class="muted small">Customer</span><br><strong>${esc(customers[0] ? customers[0].name : '')}</strong></div>`
    : `<label class="span2">Contractor / customer *
        <span class="row"><select data-h="customer_id" data-combo aria-label="Customer" required>
          <option value="">Pick a customer…</option>
          ${customers.map((c) => `<option value="${c.id}" ${c.id === Number(h.customer_id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select><a href="/customers/new" target="_blank" class="small">+ New customer</a></span></label>`}
      ${portal ? '' : loginSelect(h)}
      ${field('job_name', 'Job name')}
      ${field('po_number', 'Project / PO #')}
      ${repField(h)}
      ${portal ? '' : field('need_by', 'Need by', 'date')}
      <label>Pickup, delivery or run on site
        <select data-h="fulfillment">
          <option value="pickup" ${h.fulfillment === 'pickup' || !h.fulfillment ? 'selected' : ''}>Pickup</option>
          <option value="delivery" ${h.fulfillment === 'delivery' ? 'selected' : ''}>Delivery</option>
          <option value="run_on_site" ${h.fulfillment === 'run_on_site' ? 'selected' : ''}>Run on site (standing seam or Board &amp; Batten)</option>
        </select></label>
      <label class="span2">Job address${atJob(h.fulfillment) ? ' *' : ''}<input data-h="job_address_text" value="${esc(h.job_address_text ?? '')}"
        class="${atJob(h.fulfillment) && !String(h.job_address_text || '').trim() ? 'missing' : ''}" placeholder="${atJob(h.fulfillment) ? 'Street, city, state, ZIP' : 'Not needed for pickup'}"></label>
      <p class="span2 small muted" id="delivery-note">${esc(deliveryNote)}</p>
      ${field('contact_phone', 'Phone', 'tel')}
      ${field('contact_email', 'Email', 'email')}
    </div>`;
  }

  function footerHtml() {
    const h = state.header;
    if (portal) return portalFooterHtml();
    // Discount as dollars or a percent of the materials (Tyler 2026-12-02).
    const discountField = () => {
      const kind = discountKind();
      const val = h.discount_input ?? (kind === 'pct' ? h.discount_pct : h.discount_amount);
      return `<label>Discount<span class="row"><select data-h="discount_kind" aria-label="Dollars or percent" class="unit-pick">
        <option value="amount" ${kind === 'amount' ? 'selected' : ''}>$</option><option value="pct" ${kind === 'pct' ? 'selected' : ''}>%</option></select>
        <input data-h="discount_input" type="number" step="0.01" min="0" ${kind === 'pct' ? 'max="100"' : ''} value="${esc(Number(val) ? Number(val) : '')}"></span></label>`;
    };
    const moneyField = (name, label) =>
      `<label>${label}<span class="row"><span class="unit">$</span><input data-h="${name}" type="number" step="0.01" min="0" value="${esc(h[name] || '')}"></span></label>`;
    return `<div class="form-foot">
      <div class="card form-grid">
        ${moneyField('delivery_charge', 'Delivery charge')}
        <label>Machine setup<span class="row"><span class="unit">$</span><input data-h="setup_charge" type="number" step="0.01" min="0"
          value="${esc(h.setup_charge ?? '')}" placeholder="${setupFee.toFixed(2)}"
          title="With standing seam or Board &amp; Batten. Blank = the standard $${setupFee.toFixed(2)}; 0 = no setup fee."></span></label>
        ${discountField()}
        ${Number(h.deposit_amount) ? `<p class="muted small">Deposit received: $${Number(h.deposit_amount).toFixed(2)} (recorded on the order page).</p>` : ''}
        <label>Sales tax<span class="row"><input data-h="tax_rate" type="number" step="0.001" min="0" max="99"
          value="${esc(h.tax_rate ?? '')}"><span class="unit">%</span></span></label>
        <label class="check"><input type="checkbox" data-h="tax_exempt" ${h.tax_exempt ? 'checked' : ''}> Tax exempt</label>
        <label class="span2">Note to customer (prints on the invoice)<textarea data-h="customer_memo" rows="2" maxlength="1000">${esc(h.customer_memo ?? '')}</textarea></label>
        <label class="span2">Shop notes (internal)<textarea data-h="internal_notes" rows="2">${esc(h.internal_notes ?? '')}</textarea></label>
        <label>Completed by<input data-h="completed_by" value="${esc(h.completed_by ?? '')}"></label>
        <label>Inspected by<input data-h="inspected_by" value="${esc(h.inspected_by ?? '')}"></label>
      </div>
      <div class="card totals-card">
        <table class="totals">
          <tr><th>Total sq ft</th><td id="t-sqft"></td></tr>
          <tr><th>Total LF</th><td id="t-lf"></td></tr>
          <tr><th>Materials</th><td id="t-lines"></td></tr>
          <tr><th>Delivery</th><td id="t-delivery"></td></tr>
          <tr><th>Machine setup</th><td id="t-setup"></td></tr>
          <tr><th>Discount</th><td id="t-discount"></td></tr>
          <tr><th>Subtotal</th><td id="t-subtotal"></td></tr>
          <tr><th id="t-tax-label">Sales tax</th><td id="t-tax"></td></tr>
          <tr class="grand"><th>Total</th><td id="t-total"></td></tr>
        </table>
        <label class="check accessories-check"><input type="checkbox" data-h="accessories_checked" ${h.accessories_checked ? 'checked' : ''}>
          I've added any other accessories this job needs (pipe boots, jacks, butyl tape, sealant…)</label>
        <button type="button" class="btn primary big" data-act="save">Save ${!h.status || h.status === 'quote' ? 'quote' : 'order'}</button>
        <a class="btn" href="${h.order_id ? `/orders/${h.order_id}` : '/orders'}">Cancel</a>
      </div>
    </div>`;
  }

  // The portal: a note for the shop, and totals only if this customer sees them.
  function portalFooterHtml() {
    const h = state.header;
    return `<div class="form-foot">
      <div class="card form-grid">
        <label class="span2">Notes for us (optional)<textarea data-h="customer_note" rows="3" maxlength="2000"
          placeholder="Anything we should know: trim details, delivery directions, questions">${esc(h.customer_note ?? '')}</textarea></label>
        <p class="span2 muted small">Prices are from our current price list. Add drawings for custom trim after you save.
          Saving doesn't order anything: you'll see the quote and can approve it from there.</p>
      </div>
      <div class="card totals-card">
        <table class="totals" ${portal.totals ? '' : 'hidden'}>
          <tr><th>Total sq ft</th><td id="t-sqft"></td></tr>
          <tr><th>Total LF</th><td id="t-lf"></td></tr>
          <tr hidden><th>Materials</th><td id="t-lines"></td></tr>
          <tr hidden><th>Delivery</th><td id="t-delivery"></td></tr>
          <tr hidden><th>Machine setup</th><td id="t-setup"></td></tr>
          <tr hidden><th>Discount</th><td id="t-discount"></td></tr>
          <tr><th>Subtotal</th><td id="t-subtotal"></td></tr>
          <tr><th id="t-tax-label">Sales tax</th><td id="t-tax"></td></tr>
          <tr class="grand"><th>Total</th><td id="t-total"></td></tr>
        </table>
        <label class="check accessories-check"><input type="checkbox" data-h="accessories_checked" ${h.accessories_checked ? 'checked' : ''}>
          I've added any other accessories I need (pipe boots, jacks, butyl tape, sealant…)</label>
        <button type="button" class="btn primary big" data-act="save">Save quote</button>
        <a class="btn" href="${h.order_id ? `/portal/orders/${h.order_id}` : '/portal'}">Cancel</a>
      </div>
    </div>`;
  }

  // --------------------------------------------------------------- closures
  // PBR and Tuff Rib: 1 inside and 1 outside closure per panel, figured like screws.
  function panelLines() {
    return state.sections.filter((s) => !s.extra).flatMap((s) => s.items).map((row) => ({
      product_id: row.product_id, color_id: row.color_id, pieces: row.pieces, length_in: lengthIn(row), width_in: row.width_in,
      screw_option: row.screw_option,
    }));
  }
  const hasClosurePanels = () => state.sections.some((s) => s.items.some((r) => {
    const p = productById.get(Number(r.product_id));
    return p && p.category === 'panel' && p.fastening === 'through_fastened';
  }));

  // Standing seam and Board & Batten (concealed-fastener panels) take the machine setup fee.
  const hasSetupPanels = () => state.sections.some((s) => s.items.some((r) => {
    const p = productById.get(Number(r.product_id));
    return p && p.fastening === 'concealed';
  }));
  // Mirrors the server: blank = the standard fee on a quote (an older order keeps none), 0 = waived.
  function setupAmount() {
    if (!hasSetupPanels()) return 0;
    const v = state.header.setup_charge;
    if (v === '' || v === null || v === undefined) return !state.header.status || state.header.status === 'quote' || portal ? setupFee : 0;
    return Number(v) || 0;
  }

  const showClosures = () => hasClosurePanels() || state.sections[extraOf('Closures')].items.length > 0;

  function closuresHtml() {
    const h = state.header;
    const opt = (v, label) => `<option value="${v}" ${h.closures === v ? 'selected' : ''}>${label}</option>`;
    const { missing } = state.closures;
    // In the shop the figured counts can be changed (0 takes the line off); customers see them as figured.
    const lines = portal ? state.closures.lines : state.closures.figured;
    const qtyOf = (l) => {
      const n = h.closure_qty[l.product_id];
      return n === undefined || n === '' ? l.pieces : Number(n);
    };
    const warn = missing.length ? `<p class="alert small">No ${h.closures === 'vented' ? 'vented ' : ''}closure is set up for
      ${esc(missing.join(' or '))}. Pick "No closures" and add them as lines.</p>` : '';
    const body = h.closures === 'none'
      ? '<p class="muted small">No closures on this quote. Add them as lines if they need some.</p>'
      : !lines.length ? warn : `${warn}<table class="lines edit">
      <thead><tr><th>Qty</th><th>Closures</th><th></th><th class="num price-col">Price</th><th class="num amount-col">Amount</th></tr></thead>
      <tbody>${lines.map((l) => {
        const p = productById.get(l.product_id);
        const n = portal ? l.pieces : qtyOf(l);
        const changed = !portal && n !== l.pieces;
        return `<tr><td>${portal ? n : `<input class="qty" data-cq="${l.product_id}" type="number" min="0" step="1" value="${n}"
            aria-label="Quantity" title="Change how many; clear it to go back to ${l.pieces}">`}</td>
          <td>${esc(p ? p.name : '')}<div class="muted small">${esc(l.description)}${changed
            ? ` <strong>Changed from ${l.pieces}.</strong> <button type="button" class="linkish" data-act="closure-reset" data-p="${l.product_id}">Use ${l.pieces}</button>` : ''}</div></td><td></td>
          <td class="num price-col">${l.unit_price === '' ? '<span class="missing-text">no price set</span>' : money(Number(l.unit_price))}</td>
          <td class="num amount-col" data-amt="${l.product_id}">${l.unit_price === '' ? '' : money(round2(n * l.unit_price))}</td></tr>`;
      }).join('')}</tbody></table>`;
    return `<div class="section-head screws-head">
        <strong>Closures</strong>
        <label>Type <select data-h="closures">
          ${opt('standard', 'Standard (1 inside, 1 outside per panel)')}
          ${opt('vented', 'Vented (vented outside closure)')}
          ${opt('none', 'No closures')}</select></label>
        <span class="section-total"></span>
      </div>${body}`;
  }

  // ----------------------------------------------------------------- screws
  function figureScrews() {
    const lines = state.sections.filter((s) => !s.extra).flatMap((s) => s.items.map((row) => ({
      product_id: row.product_id, color_id: row.color_id, pieces: row.pieces, length_in: lengthIn(row), width_in: row.width_in,
      screw_option: row.screw_option, area: s.area,
    })));
    return window.Screws.figure(lines, priced().products, priced().rules,
      { framing: state.header.framing, length: state.header.screw_length, trimFor: state.header.trim_screws_for || '' });
  }

  function screwControlsHtml() {
    const h = state.header;
    const { options: lengths, usual } = window.Screws.lengths(screwRules, h.framing);
    const current = lengths.includes(h.screw_length) ? h.screw_length : usual;
    return `<div class="section-head screws-head">
        <strong>Screws</strong>
        <label class="check"><input type="checkbox" data-h="auto_screws" ${h.auto_screws ? 'checked' : ''}> Figure screws automatically</label>
        ${h.auto_screws ? `<label>Framing <select data-h="framing">
            <option value="wood" ${h.framing !== 'steel' ? 'selected' : ''}>Wood</option>
            <option value="steel" ${h.framing === 'steel' ? 'selected' : ''}>Steel</option></select></label>
          ${lengths.length ? `<label>Length <select data-h="screw_length">${lengths.map((l) =>
            `<option ${l === current ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>` : ''}
          ${trimScrewsHtml()}` : ''}
        <span class="section-total"></span>
      </div>
      <div id="screws-lines"></div>`;
  }

  function renderSections() {
    return state.sections.map((s, si) => (s.extra ? '' : sectionHtml(s, si))).join('');
  }

  // "Trim screws for": shown when a line has trim with screw rules. Blank means
  // "from the panels on the quote"; with no panels someone has to pick.
  function trimScrewsHtml() {
    const hasTrim = state.sections.some((s) => s.items.some((r) => r.product_id && window.Screws.hasRules(screwRules, r.product_id)));
    if (!hasTrim) return '';
    const h = state.header;
    const inferred = state.screws.trimFor && !h.trim_screws_for ? state.screws.trimFor : '';
    const opt = (v, label) => `<option value="${v}" ${(h.trim_screws_for || '') === v ? 'selected' : ''}>${label}</option>`;
    return `<label>Trim screws for <select data-h="trim_screws_for" class="${state.screws.needsTrimChoice ? 'missing' : ''}">
        ${opt('', inferred ? `${window.Screws.SYSTEMS[inferred]} (from the panels)` : 'Pick one…')}
        ${opt('through_fastened', 'Through-fastener panels')}${opt('concealed', 'Standing seam')}${opt('none', 'No trim screws')}
      </select></label>`;
  }

  function screwLinesHtml() {
    const { lines, missing } = state.screws;
    const warn = missing.length ? `<p class="alert small">No screws are set up for ${esc(missing.join(' or '))} on
      ${state.header.framing === 'steel' ? 'steel' : 'wood'} framing, so those panels get none. Add them as lines, or an Admin can set them up under Admin &gt; Screws.</p>` : '';
    if (!state.header.auto_screws) {
      return '<p class="muted small">Add screws as lines yourself, or tick the box to figure them from the panels and trim.</p>';
    }
    const pick = state.screws.needsTrimChoice
      ? '<p class="alert small">This quote has trim but no panels. Pick which screws the trim gets ("Trim screws for").</p>' : '';
    if (!lines.length) return `${pick}${warn}<p class="muted small">Screws and clips are added here from the panels and trim on this quote.</p>`;
    return `${pick}${warn}<table class="lines edit">
      <thead><tr><th>Qty</th><th>Screws</th><th>Color</th><th class="num price-col">Price</th><th class="num amount-col">Amount</th></tr></thead>
      <tbody>${lines.map((l) => {
        const p = productById.get(l.product_id);
        const c = colorById.get(l.color_id);
        const unit = p && p.unit === 'bag' ? (l.pieces === 1 ? 'bag' : 'bags') : '';
        return `<tr><td>${l.pieces} ${unit}</td>
          <td>${esc(p ? p.name : '')}<div class="muted small">${esc(l.description)}</div></td>
          <td>${esc(c ? c.label || c.name : '')}</td>
          <td class="num price-col">${l.unit_price === '' ? '<span class="missing-text">no price set</span>' : money(Number(l.unit_price))}</td>
          <td class="num amount-col">${l.unit_price === '' ? '' : money(round2(l.pieces * l.unit_price))}</td></tr>`;
      }).join('')}</tbody></table>`;
  }

  function render() {
    if (portal && !portal.prices) root.classList.add('hide-prices');
    root.innerHTML = `${state.header.renew ? `<div class="notice">Reopening an expired quote: every line with a list price now has <strong>today's price</strong>
      (with this customer's premiums). Check the lines, then Save. It will be good for two more weeks.</div>` : ''}<div id="form-error" class="alert" hidden></div>
      ${headerHtml()}
      <p class="notice drawing-reminder">📎 If any piece is different from its standard profile in any way, use <strong>Upload</strong>
        on that line to add a drawing with dimensions (PDF or picture).</p>
      <div id="sections">${renderSections()}</div>
      <button type="button" class="btn" data-act="add-section">+ Add section</button>
      <div class="section screws" id="closures-box"><div id="closures-auto"></div>${extraHtml('Closures')}</div>
      <div class="section screws" id="screws-box"><div id="screws-auto">${screwControlsHtml()}</div>${extraHtml('Screws')}</div>
      ${portal ? '' : '<div class="card coil-box" id="coil-box" hidden></div>'}
      ${footerHtml()}`;
    recompute();
  }

  // The coil a line takes (public/coil-need.js), for the section totals and Coil needed box.
  function coilLine(row) {
    const p = productById.get(Number(row.product_id));
    if (!p) return null;
    // A piece with no length typed is a standard length (trim and downspouts: 10').
    return { category: p.category, pieces: row.pieces, length_in: lengthIn(row) || p.standard_length_in, width_in: row.width_in, girth: p.girth,
      coil_extra: p.coil_extra, coil_width: p.coil_width, gauge: p.gauge, color_id: Number(row.color_id) || null };
  }
  function coilBox(coilLines) {
    const box = root.querySelector('#coil-box');
    if (!box) return;
    const rows = window.CoilNeed.totals(coilLines);
    box.hidden = !rows.length;
    box.innerHTML = rows.length ? `<h3>Coil needed</h3><table class="list coil-need"><thead><tr><th>Color</th><th>Gauge</th>
      <th>Coil width</th><th class="num">Linear feet</th></tr></thead><tbody>${rows.map((t) => {
      const c = colorById.get(t.color_id) || (order.hidden_colors || []).find((x) => x.id === t.color_id);
      return `<tr><td>${esc(c ? `${c.name}${c.supplier ? ` (${c.supplier})` : ''}` : 'Color')}</td><td>${t.gauge ? `${t.gauge} ga` : ''}</td>
        <td>${t.width ? `${window.CoilNeed.inches(t.width)}"` : '<span class="muted">not set</span>'}</td>
        <td class="num">${fmt(t.lf)}'</td></tr>`;
    }).join('')}</tbody></table>` : '';
  }

  function recompute() {
    let sqft = 0; let lf = 0; let lines = 0; let taxable = 0;
    const coilLines = [];
    state.sections.forEach((s, si) => {
      let sSq = 0; let sLf = 0; let sCoil = 0;
      s.items.forEach((row, ii) => {
        const cl = portal ? null : coilLine(row);
        const cc = cl && window.CoilNeed.lineCoil(cl);
        if (cc) { sCoil += cc.lf; coilLines.push(cl); }
        const tr = root.querySelector(`tr[data-s="${si}"][data-i="${ii}"]`);
        const c = compute(row);
        tr.querySelector('.billed').textContent = !c.unit ? ''
          : c.per || c.perWidth ? `${fmt(c.qty)} × ${[c.perWidth ? `${fmt(c.perWidth)}"` : '', c.per ? `${fmt(c.per / 12)}'` : '']
            .filter(Boolean).join(' × ')}` : `${fmt(c.qty)} ${UNIT[c.unit]}`;
        tr.querySelector('.ft').classList.toggle('missing', !!c.tooLong);
        tr.querySelector('.ft').title = c.tooLong ? `Longest piece is ${Number(productById.get(Number(row.product_id)).max_length_in) / 12}'` : '';
        tr.querySelector('.amount').textContent = c.unit ? money(c.amount) : '';
        tr.querySelector('.price').classList.toggle('missing', !!c.unit && row.unit_price === '');
        if (c.unit === 'sqft') sSq += c.qty;
        if (c.unit === 'lf') sLf += c.qty;
        // Panels sold by the foot also count their covered sq ft: 36" Tuff Rib, PBR and R Panel
        // cover 3 sq ft a foot (Tyler 2026-12-22).
        const lp = productById.get(Number(row.product_id));
        if (c.unit === 'lf' && lp && lp.category === 'panel' && Number(lp.cov) > 0) sSq += (c.qty * Number(lp.cov)) / 12;
        lines += c.amount;
        if (productById.get(Number(row.product_id))?.taxable) taxable += c.amount;
      });
      sqft += sSq; lf += sLf;
      root.querySelector(`fieldset[data-s="${si}"] .section-total`).textContent =
        [sSq ? `${fmt(round2(sSq))} sq ft` : '', sLf ? `${fmt(round2(sLf))} LF` : '',
          sCoil ? `${fmt(Math.round(sCoil * 10) / 10)}' of coil` : ''].filter(Boolean).join(' · ');
    });
    coilBox(coilLines);
    const figured = hasClosurePanels() ? window.Screws.closures(panelLines(), priced().products, state.header.closures)
      : { lines: [], missing: [] };
    state.closures = { figured: figured.lines, missing: figured.missing,
      lines: window.Screws.withClosureQty(figured.lines, portal ? null : state.header.closure_qty) };
    let closureTotal = 0;
    for (const l of state.closures.lines) {
      if (l.unit_price === '') continue;
      const amt = round2(l.pieces * l.unit_price);
      closureTotal += amt;
      lines += amt;
      if (productById.get(l.product_id)?.taxable !== false) taxable += amt;
    }
    const cbox = root.querySelector('#closures-box');
    const cauto = root.querySelector('#closures-auto');
    const cfocus = document.activeElement && cauto.contains(document.activeElement) ? document.activeElement : null;
    cbox.hidden = !showClosures();
    if (cfocus && cfocus.dataset.cq) {
      // Typing a count: only the amounts change, so the box isn't redrawn under the cursor.
      for (const l of state.closures.figured) {
        const cell = cauto.querySelector(`[data-amt="${l.product_id}"]`);
        const n = state.closures.lines.find((x) => x.product_id === l.product_id)?.pieces || 0;
        if (cell && l.unit_price !== '') cell.textContent = money(round2(n * l.unit_price));
      }
    } else {
      cauto.innerHTML = cbox.hidden ? '' : closuresHtml();
      if (cfocus && cfocus.dataset.h) cauto.querySelector(`[data-h="${cfocus.dataset.h}"]`)?.focus();
    }
    if (!cbox.hidden) {
      cauto.querySelector('.section-total').textContent = closureTotal && (!portal || portal.prices) ? money(round2(closureTotal)) : '';
    }
    state.screws = state.header.auto_screws ? figureScrews() : { lines: [], missing: [] };
    let screwTotal = 0;
    for (const l of state.screws.lines) {
      if (l.unit_price === '') continue;
      const amt = round2(l.pieces * l.unit_price);
      screwTotal += amt;
      lines += amt;
      if (productById.get(l.product_id)?.taxable !== false) taxable += amt;
    }
    const box = root.querySelector('#screws-auto');
    const focused = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.h : null;
    box.innerHTML = screwControlsHtml();
    if (focused) box.querySelector(`[data-h="${focused}"]`)?.focus();
    root.querySelector('#screws-lines').innerHTML = screwLinesHtml();
    root.querySelector('#screws-auto .section-total').textContent = screwTotal && (!portal || portal.prices) ? money(round2(screwTotal)) : '';
    const delivery = Number(state.header.delivery_charge) || 0;
    // A percent discount comes off the materials (all the lines), like the server figures it.
    if (discountKind() === 'pct') state.header.discount_amount = round2((lines * (Number(state.header.discount_pct) || 0)) / 100);
    const discount = Number(state.header.discount_amount) || 0;
    root.querySelector('#t-sqft').textContent = fmt(round2(sqft));
    root.querySelector('#t-lf').textContent = fmt(round2(lf));
    root.querySelector('#t-lines').textContent = money(round2(lines));
    root.querySelector('#t-delivery').textContent = money(delivery);
    const setup = setupAmount();
    root.querySelector('#t-setup').textContent = money(setup);
    root.querySelector('#t-discount').textContent = discount ? `−${money(discount)}` : money(0);
    // Mirrors v_order_totals: tax on taxable materials after the discount; delivery isn't taxed.
    const rate = Number(state.header.tax_rate) || 0;
    const base = Math.max(taxable - (lines > 0 ? (discount * taxable) / lines : 0), 0);
    const tax = state.header.tax_exempt ? 0 : round2((base * rate) / 100);
    const subtotal = round2(lines + delivery + setup - discount);
    root.querySelector('#t-subtotal').textContent = money(subtotal);
    root.querySelector('#t-tax-label').textContent = state.header.tax_exempt ? 'Sales tax (exempt)' : `Sales tax (${rate}%)`;
    root.querySelector('#t-tax').textContent = money(tax);
    root.querySelector('#t-total').textContent = money(round2(subtotal + tax));
  }

  // ----------------------------------------------------------------- events
  function rowOf(el) {
    const tr = el.closest('tr[data-s]');
    return tr ? { row: state.sections[tr.dataset.s].items[tr.dataset.i], tr } : null;
  }

  function onProductOrColor(row) {
    const p = productById.get(Number(row.product_id));
    if (p && p.no_color) row.color_id = '';
    if (p && p.category === 'panel' && p.unit === 'sqft') {
      const w = Number(row.width_in);
      if (!(w >= Number(p.cov_min) && w <= Number(p.cov_max))) row.width_in = String(Number(p.cov));
    } else if (p && p.unit === 'each' && (p.girth || p.category === 'trim')) {
      // A new trim starts at the width its list price is for (e.g. $20.40 / $3.40 = 6").
      if (row.width_in === '' || row.width_in === undefined || row.lastProduct !== p.id) {
        const std = window.TrimPrice.standardWidth(p);
        row.width_in = std ? String(std) : '';
      }
    } else if (!window.TrimPrice.flatPriced(p)) {
      row.width_in = '';
    } else if (row.lastProduct !== undefined && row.lastProduct !== null && row.lastProduct !== p.id
      && !window.TrimPrice.flatPriced(productById.get(Number(row.lastProduct)))) {
      row.width_in = '';
    }
    row.lastProduct = p ? p.id : null;
    row.unit_price = listPrice(p, Number(row.color_id), row.width_in);
  }

  root.addEventListener('change', (e) => {
    if (e.target.dataset.cq) setTimeout(recompute);
    if (e.target.dataset.h === 'fulfillment' || e.target.dataset.h === 'job_address_text') {
      const addr = root.querySelector('[data-h="job_address_text"]');
      if (addr) {
        addr.classList.toggle('missing', atJob(state.header.fulfillment) && !addr.value.trim());
        addr.placeholder = atJob(state.header.fulfillment) ? 'Street, city, state, ZIP' : 'Not needed for pickup';
        addr.previousSibling.textContent = `Job address${atJob(state.header.fulfillment) ? ' *' : ''}`;
      }
      figureDelivery();
    }
    // Files picked for a line wait until the quote is saved.
    if (e.target.matches('[data-upload]')) {
      const r = rowOf(e.target);
      const ok = [...e.target.files].filter((f) => /^(application\/pdf|image\/(jpeg|png))$/.test(f.type) && f.size <= 20 * 1024 * 1024);
      if (ok.length < e.target.files.length) showError('Only PDFs and pictures (JPG or PNG) up to 20 MB can be uploaded.');
      r.row.files = [...(r.row.files || []), ...ok];
      dirty = true;
      const { s, i } = r.tr.dataset;
      r.tr.outerHTML = rowHtml(r.row, s, i);
      recompute();
    }
  });

  // After saving: send each line's picked files to its saved line. Says which didn't go.
  async function uploadFiles(out) {
    const failed = [];
    for (const sec of state.sections) {
      for (const row of sec.items) {
        const lineId = out.keys && out.keys[row.ckey];
        for (const f of row.files || []) {
          const url = portal ? `/portal/orders/${out.order_id}/files?line=${lineId || ''}`
            : `/orders/${out.order_id}/attachments?line=${lineId || ''}`;
          try {
            const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': f.type, 'X-Filename': encodeURIComponent(f.name) }, body: f });
            if (!r.ok) failed.push(f.name);
          } catch (err) { failed.push(f.name); }
        }
      }
    }
    return failed;
  }

  root.addEventListener('input', (e) => {
    const t = e.target;
    dirty = true;
    if (t.dataset.h) state.header[t.dataset.h] = t.type === 'checkbox' ? t.checked : t.value;
    // Typing a delivery charge (0 = waived) keeps it; clearing the box lets the miles figure it.
    if (t.dataset.h === 'delivery_charge') state.header.delivery_charge_manual = t.value.trim() !== '';
    if (t.dataset.h === 'discount_kind' || t.dataset.h === 'discount_input') syncDiscount(t);
    if (t.dataset.h === 'need_by') {
      const note = root.querySelector('#need-by-note');
      if (note) { note.textContent = needByNote(t.value); note.classList.toggle('rush', rushDays(t.value) < RUSH_DAYS); }
    }
    else if (t.dataset.sf) state.sections[t.closest('fieldset').dataset.s][t.dataset.sf] = t.value;
    else if (t.dataset.f) {
      const r = rowOf(t);
      // Picking a gauge picks that gauge's item.
      if (t.dataset.f === 'gauge_pick') { t.dataset.f = 'product_id'; }
      r.row[t.dataset.f] = t.value;
      if (t.dataset.f === 'rib') t.classList.toggle('missing', !t.value);
      if (t.dataset.f === 'product_id' || t.dataset.f === 'color_id') {
        onProductOrColor(r.row);
        const { s, i } = r.tr.dataset;
        r.tr.outerHTML = rowHtml(r.row, s, i);
      }
      // Trim: the piece price follows the flat width.
      const p = productById.get(Number(r.row.product_id));
      if (t.dataset.f === 'width_in' && p && (p.unit === 'each' || Number(p.coil_extra) > 0)) {
        r.row.unit_price = listPrice(p, Number(r.row.color_id), r.row.width_in);
        r.tr.querySelector('[data-f="unit_price"]').value = r.row.unit_price;
        // Board & Batten: the coil it takes follows the coverage.
        const note = r.tr.querySelector('.coil-note');
        const w = Number(r.row.width_in);
        if (note && w > 0) note.textContent = `uses ${inchesText(w + Number(p.coil_extra))}" coil${w < 11.375 ? ', remove left guide rod' : ''}`;
      }
    }
    if (t.dataset.cq) {
      if (t.value === '') delete state.header.closure_qty[t.dataset.cq];
      else state.header.closure_qty[t.dataset.cq] = t.value;
    }
    if (t.dataset.h === 'accessories_checked') t.closest('label').classList.toggle('missing', !t.checked);
    if (t.dataset.h === 'auto_screws') { toggleScrews(t.checked); return; }
    // Picking whose quote it is fills the sales rep, if it's blank.
    if (t.dataset.h === 'customer_login_id' && !String(state.header.sales_rep || '').trim()) {
      const c = customers.find((x) => x.id === Number(state.header.customer_id));
      const l = c && (c.logins || []).find((x) => x.id === Number(t.value));
      const rep = root.querySelector('[data-h="sales_rep"]');
      if (l && rep) { state.header.sales_rep = l.name; rep.value = l.name; }
    }
    if (t.dataset.h === 'customer_id') {
      const c = customers.find((x) => x.id === Number(t.value));
      if (c) {
        state.header.contact_phone = state.header.contact_phone || c.phone || '';
        state.header.contact_email = state.header.contact_email || c.email || '';
        state.header.fulfillment = c.default_fulfillment;
        state.header.tax_exempt = !!c.tax_exempt;
        state.header.customer_login_id = '';
        // A different premium: lines still at the old list price move to the new one.
        for (const sec of state.sections) {
          for (const row of sec.items) {
            const p = productById.get(Number(row.product_id));
            if (!p || row.unit_price === '') continue;
            const before = listPrice(p, Number(row.color_id), row.width_in, premiumPct(pricedFor, p));
            if (before !== '' && Number(before) === Number(row.unit_price)) row.unit_price = listPrice(p, Number(row.color_id), row.width_in);
          }
        }
        pricedFor = state.header.customer_id;
        render();
        return;
      }
    }
    recompute();
  });

  // Turning automatic screws off keeps the screws figured so far as ordinary
  // lines; turning it on replaces a hand-made Screws section.
  function toggleScrews(on) {
    if (on) {
      const i = state.sections.findIndex((s) => s.label === 'Screws' && !s.extra);
      if (i >= 0 && (!state.sections[i].items.some((r) => r.product_id)
          || window.confirm('Replace the Screws section you typed with screws figured from the panels?'))) {
        state.sections.splice(i, 1);
      }
      state.header.auto_screws = true;
    } else {
      const figured = state.screws.lines;
      const added = state.sections[extraOf('Screws')];
      state.header.auto_screws = false;
      if (figured.length || added.items.length) {
        state.sections.splice(extraOf('Screws'), 0, {
          section_id: state.screwSectionId, area: 'other', label: 'Screws',
          items: [...figured.map((l) => toRow({ ...l, unit_price: l.unit_price === '' ? '' : Number(l.unit_price).toFixed(2) })),
            ...added.items],
        });
        added.items = [];
        state.screwSectionId = null;
      }
    }
    render();
  }

  function addRow(si) {
    const items = state.sections[si].items;
    const prev = items[items.length - 1];
    // A new line starts as a copy of the one above (same panel, color and width):
    // cut sheets are mostly several lengths of the same panel.
    items.push(prev
      ? { ...prev, order_item_id: null, pieces: '', ft: '', inch: '', description: '', ckey: newKey(), saved_files: [], files: [] }
      : toRow({}));
    render();
    const rows = root.querySelectorAll(`fieldset[data-s="${si}"] tbody tr`);
    rows[rows.length - 1].querySelector(prev ? '.qty' : '.product').focus();
  }

  root.addEventListener('click', (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    const fs = e.target.closest('fieldset');
    const si = fs ? Number(fs.dataset.s) : null;
    if (act === 'add-row') addRow(si);
    if (act === 'remove-row') {
      const tr = e.target.closest('tr');
      state.sections[si].items.splice(Number(tr.dataset.i), 1);
      dirty = true; render();
    }
    if (act === 'add-section') {
      const used = new Set(state.sections.filter((s) => !s.extra).map((s) => s.area));
      const area = ['roof', 'wall', 'trim'].find((a) => !used.has(a)) || 'other';
      state.sections.splice(extraOf('Screws'), 0, { section_id: null, area, label: '', items: [] });
      dirty = true; render();
    }
    if (act === 'remove-section') {
      if (state.sections[si].items.length && !window.confirm('Remove this section and its lines?')) return;
      state.sections.splice(si, 1);
      dirty = true; render();
    }
    if (act === 'closure-reset') {
      delete state.header.closure_qty[e.target.dataset.p];
      dirty = true; recompute();
    }
    if (act === 'save') save(e.target);
    if (act === 'pick-panel') {
      const tr = e.target.closest('tr');
      openPanelPicker(state.sections[si].items[Number(tr.dataset.i)], tr);
    }
  });

  // "See panels with pictures" (Tyler 2026-12-01): pick the profile from its picture, then the gauge.
  function panelProfiles() {
    const byId = new Map();
    for (const p of products) {
      if (p.category !== 'panel' || !p.profile_id) continue;
      if (!byId.has(p.profile_id)) {
        byId.set(p.profile_id, { id: p.profile_id, name: p.profile_name, picture: p.picture, blurb: p.blurb, seam: p.seam_type, rib: p.has_rib, items: [] });
      }
      byId.get(p.profile_id).items.push(p);
    }
    const list = [...byId.values()];
    for (const pr of list) pr.items.sort((a, b) => (Number(a.gauge) || 0) - (Number(b.gauge) || 0));
    return [['Standing seam: snap lock', list.filter((x) => x.seam === 'snap_lock')],
      ['Standing seam: mechanical', list.filter((x) => x.seam === 'mechanical')],
      ['Wall panels', list.filter((x) => !x.seam && x.rib)],
      ['Other panels', list.filter((x) => !x.seam && !x.rib)]].filter(([, l]) => l.length);
  }
  function openPanelPicker(row, tr) {
    const groups = panelProfiles();
    const box = document.createElement('div');
    box.className = 'picker-backdrop';
    const card = (pr) => `<div class="picker-card">
        <div class="picker-text"><strong>${esc(pr.name)}</strong>${pr.blurb ? `<span class="muted small">${esc(pr.blurb)}</span>` : ''}
        <span class="picker-gauges">${pr.items.map((p) => `<button type="button" class="btn small ${Number(row.product_id) === p.id ? 'primary' : ''}"
          data-pick="${p.id}">${p.gauge ? `${esc(p.gauge)} ga` : esc(p.name)}</button>`).join('')}</span></div>
        ${pr.picture ? `<img srcset="${esc(pr.picture)}?v=4 2x" alt="${esc(pr.name)}" loading="lazy">` : ''}</div>`;
    box.innerHTML = `<div class="picker" role="dialog" aria-label="Pick a panel">
      <div class="picker-head"><strong>Pick a panel, then its gauge</strong>
        <button type="button" class="icon" data-close title="Close">✕</button></div>
      ${groups.map(([title, list]) => `<h3>${esc(title)}</h3><div class="picker-grid">${list.map(card).join('')}</div>`).join('')}
    </div>`;
    const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    box.addEventListener('click', (e) => {
      if (e.target === box || e.target.closest('[data-close]')) return close();
      const b = e.target.closest('[data-pick]');
      if (!b) return;
      row.product_id = b.dataset.pick;
      onProductOrColor(row);
      dirty = true;
      const { s, i } = tr.dataset;
      tr.outerHTML = rowHtml(row, s, i);
      close();
      recompute();
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(box);
  }

  // Enter in a line adds the next line (like moving down the cut sheet).
  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName === 'TEXTAREA') return;
    e.preventDefault();
    const tr = e.target.closest('tr[data-s]');
    if (tr && Number(tr.dataset.i) === state.sections[tr.dataset.s].items.length - 1) addRow(Number(tr.dataset.s));
  });

  function showError(msg) {
    const box = root.querySelector('#form-error');
    box.textContent = msg;
    box.hidden = false;
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function save(button) {
    const sections = [];
    for (const s of state.sections) {
      const items = [];
      for (const [n, row] of s.items.entries()) {
        const blank = !row.product_id && row.pieces === '' && row.ft === '' && row.inch === '';
        if (blank) continue;
        const len = lengthIn(row);
        if (Number.isNaN(len)) {
          return showError(`${AREAS[s.area]}, line ${n + 1}: the length "${row.ft}' ${row.inch}"" isn't a length I can read. Use inches like 6, 6.5 or 6 1/2.`);
        }
        items.push({
          order_item_id: row.order_item_id,
          product_id: row.product_id,
          color_id: row.color_id || null,
          pieces: row.pieces,
          length_in: len,
          width_in: row.width_in,
          unit_price: row.unit_price,
          description: row.description,
          screw_option: row.screw_option || null,
          ckey: row.ckey,
          rib: row.rib || null,
          pitch: [row.pitch1, row.pitch2].map((x) => String(x || '').trim()).filter(Boolean).map((x) => `${x}:12`).join(' to ') || null,
          dims: { top_l: row.top_l, top_w: row.top_w, side_h: row.side_h },
        });
      }
      if (s.extra) s.posted = items;
      else sections.push({ section_id: s.section_id, area: s.area, label: s.label, items });
    }
    const addedScrews = state.sections[extraOf('Screws')].posted;
    const addedClosures = state.sections[extraOf('Closures')].posted;
    if (!state.header.accessories_checked) {
      const box = root.querySelector('.accessories-check');
      box.classList.add('missing');
      return showError('Tick the box by the Save button once you\'ve added any other accessories (pipe boots, jacks, butyl tape, sealant…).');
    }
    // The server figures closures and screws itself; this only keeps the sections' places.
    // Lines added by hand go with them.
    if (state.closures.lines.length || addedClosures.length) {
      sections.push({ section_id: state.closureSectionId, area: 'other', label: 'Closures', auto: true, items: addedClosures });
    }
    if (state.header.auto_screws) {
      sections.push({ section_id: state.screwSectionId, area: 'other', label: 'Screws', auto: true, items: addedScrews });
    } else if (addedScrews.length) sections.push({ section_id: null, area: 'other', label: 'Screws', items: addedScrews });
    if (atJob(state.header.fulfillment) && !String(state.header.job_address_text || '').trim()) {
      return showError(`Enter the job address for ${state.header.fulfillment === 'delivery' ? 'delivery' : 'Run on site'}.`);
    }
    button.disabled = true;
    try {
      const url = portal ? portal.action : state.header.order_id ? `/orders/${state.header.order_id}` : '/orders';
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...state.header, sections }),
      });
      const out = await res.json().catch(() => ({ ok: false,
        error: res.redirected || res.status === 401 || res.status === 403
          ? 'You were signed out or this account can\'t save quotes. Open a new tab, sign in, then come back and press Save again.'
          : `The server had a problem saving this order (error ${res.status}).` }));
      if (!out.ok) return showError(out.error);
      dirty = false;
      if (state.sections.some((sec) => sec.items.some((row) => row.files && row.files.length))) {
        button.textContent = 'Uploading files…';
        const failed = await uploadFiles(out);
        if (failed.length) {
          // Saved already, so don't let a second Save make a copy: go to the quote after a moment.
          showError(`The quote is saved, but ${failed.join(', ')} didn't upload. Taking you to the quote; add them there under Drawings.`);
          setTimeout(() => { window.location = out.redirect; }, 6000);
          return;
        }
      }
      window.location = out.redirect;
    } catch (err) {
      showError('Could not reach the server. Check your connection and try again.');
    } finally {
      button.disabled = false;
    }
  }

  window.addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });

  // Start every section with one empty line to type into.
  for (const s of state.sections) if (!s.items.length && !s.extra) s.items.push(toRow({}));
  // Reopening an expired quote (Tyler 2026-11-12): today's prices on every list-priced line.
  if (!portal && order.order_id && new URLSearchParams(window.location.search).get('renew') === '1') {
    state.header.renew = true;
    for (const sec of state.sections) {
      for (const row of sec.items) {
        const p = productById.get(Number(row.product_id));
        if (!p || p.price === null || p.price === undefined) continue;
        const price = listPrice(p, Number(row.color_id), row.width_in);
        if (price !== '') row.unit_price = price;
      }
    }
    dirty = true;
  }
  render();
}());
