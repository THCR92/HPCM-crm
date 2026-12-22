// Linear feet of coil a line takes, and the totals per coil (color, gauge and coil width),
// shared by the quote form and the order page so both agree (Tyler 2026-12-22).
// - Panels: one panel per strip of coil, so feet = pieces x length. The coil width is the
//   profile's coil width when set, else coverage + the strip a concealed-fastener panel
//   takes beyond its coverage (Board & Batten 13.5" + 3-5/8" = 17-1/8").
// - Trim, custom trim, gutter and box gutter pieces are slit from 48" coil: as many pieces as
//   fit across it come out of each length, so feet = ceil(pieces / across) x length (the
//   shop board figures it the same way).
// - Flat sheets are 4' wide, cut from 48" coil: feet = pieces x length (10' unless given).
// - Lines with no length (elbows, accessories) take no coil here.
(function (root) {
  const TRIM_COIL = 48;
  const CUT = ['panel', 'trim', 'custom_trim', 'downspout', 'flat_sheet'];
  const round1 = (n) => Math.round(n * 10) / 10;

  // l: { category, pieces, length_in (inches per piece), width_in (coverage or flat width),
  //      girth (product flat width), coil_extra, coil_width (profile), gauge, color_id }
  function lineCoil(l) {
    if (!l || !CUT.includes(l.category)) return null;
    const pieces = Number(l.pieces);
    let len = Number(l.length_in);
    if (l.category === 'flat_sheet' && !(len > 0)) len = 120;
    if (!(pieces > 0 && len > 0)) return null;
    if (l.category === 'panel') {
      const w = Number(l.width_in);
      const width = Number(l.coil_width) > 0 ? Number(l.coil_width)
        : Number(l.coil_extra) > 0 && w > 0 ? w + Number(l.coil_extra) : null;
      return { width, lf: round1((pieces * len) / 12) };
    }
    if (l.category === 'flat_sheet') return { width: TRIM_COIL, lf: round1((pieces * len) / 12) };
    // A piece made on its own machine from a set strip (downspouts: 2"x3" 10-1/2").
    if (Number(l.coil_width) > 0) return { width: Number(l.coil_width), lf: round1((pieces * len) / 12) };
    const flat = Number(l.width_in) > 0 ? Number(l.width_in) : Number(l.girth);
    if (!(flat > 0)) return { width: null, lf: round1((pieces * len) / 12) };
    const across = flat <= TRIM_COIL ? Math.max(1, Math.floor(TRIM_COIL / flat)) : 1;
    return { width: flat <= TRIM_COIL ? TRIM_COIL : flat, lf: round1((Math.ceil(pieces / across) * len) / 12) };
  }

  // Lines' coil grouped by color, gauge and coil width, most feet first. Trim with no gauge
  // is 26 ga. Lines with no color are left out (the coil isn't known yet).
  function totals(lines) {
    const by = new Map();
    for (const l of lines) {
      const c = lineCoil(l);
      if (!c || !c.lf || !l.color_id) continue;
      const gauge = Number(l.gauge) || (['trim', 'custom_trim'].includes(l.category) ? 26 : null);
      const key = `${l.color_id}|${gauge}|${c.width}`;
      const t = by.get(key) || { color_id: l.color_id, gauge, width: c.width, lf: 0 };
      t.lf = round1(t.lf + c.lf);
      by.set(key, t);
    }
    return [...by.values()].sort((a, b) => b.lf - a.lf);
  }

  // 17.125 -> 17-1/8
  function inches(n) {
    const v = Number(n);
    const whole = Math.floor(v + 1e-9);
    const eighths = Math.round((v - whole) * 8);
    if (!eighths) return String(whole);
    if (eighths === 8) return String(whole + 1);
    const g = eighths % 4 === 0 ? 4 : eighths % 2 === 0 ? 2 : 1;
    return `${whole ? `${whole}-` : ''}${eighths / g}/${8 / g}`;
  }

  const api = { lineCoil, totals, inches, TRIM_COIL };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CoilNeed = api;
}(typeof window !== 'undefined' ? window : globalThis));
