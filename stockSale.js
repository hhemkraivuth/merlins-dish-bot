// Stock for orders Lily types into BOH by hand. Takes the same counts off as an order on the web, and can give them back.
// state: { stockCount, soldOut, variantStockCount, soldOutVariants, countedAt }. countedAt[dishId] = when she last counted it.
const bangkokDay = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);

// day: "YYYY-MM-DD" of the sale. A dish she counted on a LATER day is left alone, her count already has the sale in it.
function sell(state, menu, lines, day, now = Date.now()) {
  return (lines || []).map((l) => {
    const dish = menu.find((d) => d.id === l.id);
    const qty = Math.floor(Number(l.qty));
    if (!dish || !(qty > 0)) return null;
    const out = { id: dish.id, name: dish.name, variant: l.variant || null, qty, dish: 0, variantQty: 0, at: now, left: null, recounted: false };
    const counted = state.countedAt.get(dish.id);
    if (counted && day && bangkokDay(counted) > day) return { ...out, recounted: true };
    const key = out.variant ? `${dish.id}:${out.variant}` : null;
    if (key && state.variantStockCount.has(key)) {
      const n = state.variantStockCount.get(key) - qty;
      state.variantStockCount.set(key, n);
      if (n <= 0) state.soldOutVariants.add(key);
      out.variantQty = qty;
      out.left = Math.max(0, n);
    }
    if (state.stockCount.has(dish.id)) {
      const n = state.stockCount.get(dish.id) - qty;
      state.stockCount.set(dish.id, n);
      if (n <= 0) state.soldOut.add(dish.id);
      out.dish = qty;
      if (out.left === null) out.left = Math.max(0, n);
    }
    return out;
  }).filter(Boolean);
}

// Puts back what sell() took. A count she typed after the sale wins.
function giveBack(state, taken) {
  let back = 0;
  for (const t of taken || []) {
    if ((state.countedAt.get(t.id) || 0) > t.at) continue;
    const key = t.variant ? `${t.id}:${t.variant}` : null;
    if (key && t.variantQty && state.variantStockCount.has(key)) {
      const n = state.variantStockCount.get(key) + t.variantQty;
      state.variantStockCount.set(key, n);
      if (n > 0) state.soldOutVariants.delete(key);
      back += 1;
    }
    if (t.dish && state.stockCount.has(t.id)) {
      const n = state.stockCount.get(t.id) + t.dish;
      state.stockCount.set(t.id, n);
      if (n > 0) state.soldOut.delete(t.id);
      back += 1;
    }
  }
  return back;
}

module.exports = { sell, giveBack };
