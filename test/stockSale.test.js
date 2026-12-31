const test = require("node:test");
const assert = require("node:assert");
const { sell, giveBack } = require("../stockSale");
const menu = [{ id: "rws", name: "Red Wine Beef Stew" }];
const make = () => ({ stockCount: new Map(), soldOut: new Set(), variantStockCount: new Map([["rws:regular", 2]]), soldOutVariants: new Set(), countedAt: new Map() });

test("a typed order takes the size off and deleting it gives it back", () => {
  const s = make();
  const taken = sell(s, menu, [{ id: "rws", variant: "regular", qty: 2 }], "2026-12-31", 1000);
  assert.strictEqual(s.variantStockCount.get("rws:regular"), 0);
  assert.ok(s.soldOutVariants.has("rws:regular"));
  giveBack(s, taken);
  assert.strictEqual(s.variantStockCount.get("rws:regular"), 2);
  assert.ok(!s.soldOutVariants.has("rws:regular"));
});

test("a count typed on a later day, or after the sale, wins", () => {
  const s = make();
  s.countedAt.set("rws", Date.parse("2026-12-31T10:00:00+07:00"));
  const old = sell(s, menu, [{ id: "rws", variant: "regular", qty: 1 }], "2026-12-30");
  assert.ok(old[0].recounted);
  assert.strictEqual(s.variantStockCount.get("rws:regular"), 2);
  const t = sell(s, menu, [{ id: "rws", variant: "regular", qty: 1 }], "2026-12-31", 1);
  assert.strictEqual(giveBack(s, t), 0);
});
