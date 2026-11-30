// Price of one each-priced piece (trim) at a flat width, shared by the order form and
// the server (portal quotes), so both agree. Tyler, 2026-10-21: 26 ga trim is $3.40 per
// inch of flat width (products.price_per_flat_in), at every width (ridge cap 14" flat =
// $47.60). Trim without a rate but with a standard flat width keeps its list price at that
// width and scales it per standard finished inch at others.
(function (root) {
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  // p: { price, unit, girth, flat_extra, rate, coil_extra }; width: flat inches (trim) or
  // coverage (panels); upcharge: color premium %.
  // Board & Batten (Tyler 2026-11-24): the list price is per sq ft of coil, and each panel
  // takes its coverage + coil_extra (3-5/8"), so the price per covered sq ft is
  // list x (coverage + extra) / coverage.
  function piecePrice(p, width, upcharge = 0) {
    if (!p) return null;
    const w = Number(width);
    const list = p.price === null || p.price === undefined ? null : Number(p.price);
    let base = list;
    if (p.unit === 'sqft' && Number(p.coil_extra) > 0 && w > 0 && list !== null) {
      base = (list * (w + Number(p.coil_extra))) / w;
    } else if (p.unit === 'each' && w > 0) {
      if (Number(p.rate) > 0) base = Number(p.rate) * w;
      else if (Number(p.girth) > 0 && w !== Number(p.girth) && list !== null) {
        base = (list / (Number(p.girth) - Number(p.flat_extra || 0))) * w;
      }
    }
    return base === null ? null : round2(base * (1 + (Number(upcharge) || 0) / 100));
  }

  // The flat width a piece at the list price stands for (e.g. $20.40 / $3.40 = 6").
  function standardWidth(p) {
    if (Number(p.girth) > 0) return Number(p.girth);
    if (Number(p.rate) > 0 && p.price !== null && p.price !== undefined) return round2(Number(p.price) / Number(p.rate));
    return null;
  }

  // Priced only by a flat width the line must give, with no standard one: custom trim, and
  // commercial box gutters and downspouts (Tyler 2026-11-30).
  function flatPriced(p) {
    return Boolean(p) && (p.category === 'custom_trim'
      || (p.category === 'downspout' && p.unit === 'each' && Number(p.rate) > 0 && !(Number(p.girth) > 0)));
  }

  const api = { piecePrice, standardWidth, flatPriced };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TrimPrice = api;
}(this));
