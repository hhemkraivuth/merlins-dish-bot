const test = require("node:test");
const assert = require("node:assert");
const menu = require("../menu");
const { SIZE_OPTIONS, PASTA_OPTIONS } = menu;
// Spicy Rosso is added from the menu editor on the live app, so it is not in menu.js. Mirror that here.
const MENU = [...menu.MENU, { id: "spicy_rosso", name: "Spicy Rosso", price: 215, category: "spotlight", requiresPasta: true }, { id: "braised_lamb_shank", name: "Braised Lamb Shank", price: 450, category: "main" }];
const { resolveItemId, resolveVariantId } = require("../aliases");
const { createStockCommand, stockBody } = require("../stockCommand");

function mk() {
  const st = { stockCount: new Map(), soldOut: new Set(), variantStockCount: new Map(), soldOutVariants: new Set() };
  const variantKey = (i, v) => `${i}::${v}`;
  const cmd = createStockCommand({ MENU, SIZE_OPTIONS, PASTA_OPTIONS, resolveItemId, resolveVariantId, variantKey, ...st });
  return { st, cmd, variantKey };
}
const run = (text) => { const m = mk(); const body = stockBody(text); return { ...m, out: body === null ? null : m.cmd.run(body) }; };

test("single dish behaves as before", () => {
  const { st, out } = run("left chix 5");
  assert.strictEqual(st.stockCount.get("chicken_soup"), 5);
  assert.match(out, /stock set to 5/);
});

test("single dish at 0 is sold out, and a number puts it back", () => {
  const { st, cmd } = mk();
  cmd.run("chix 0");
  assert.ok(st.soldOut.has("chicken_soup"));
  cmd.run("chix 2");
  assert.ok(!st.soldOut.has("chicken_soup"));
});

test("sizes in one dish still work, with spaces or glued", () => {
  const a = run("left rws l4 r7"); const b = run("setstock rws 4l 7r");
  for (const x of [a, b]) {
    assert.strictEqual(x.st.variantStockCount.get(x.variantKey("rws", "large")), 4);
    assert.strictEqual(x.st.variantStockCount.get(x.variantKey("rws", "regular")), 7);
  }
});

test("several dishes on one comma line (her Grab screenshot)", () => {
  const { st, out } = run("left tpb 3, noir 0, bolo 8, brocs 1, rws 1, dbs 1, bacon 13");
  assert.strictEqual(st.stockCount.get("tuscan"), 3);
  assert.strictEqual(st.stockCount.get("ragu"), 0);
  assert.ok(st.soldOut.has("ragu"));
  assert.strictEqual(st.stockCount.get("bolognese"), 8);
  assert.strictEqual(st.stockCount.get("pecorino_soup"), 1);
  assert.strictEqual(st.stockCount.get("rws"), 1);
  assert.strictEqual(st.stockCount.get("dbs"), 1);
  assert.strictEqual(st.stockCount.get("bacon_steak"), 13);
  assert.match(out, /updated \(7\)/);
  assert.ok(!/Not changed/.test(out));
});

test("one dish per line with left on its own first line", () => {
  const { st } = run("left\ntpb 3\nbolo 8\nnoir 0");
  assert.strictEqual(st.stockCount.get("tuscan"), 3);
  assert.strictEqual(st.stockCount.get("bolognese"), 8);
  assert.ok(st.soldOut.has("ragu"));
});

test("sizes and other dishes mixed: rws 2l 2r, tpb 4", () => {
  const { st, variantKey } = run("left rws 2l 2r, tpb 4");
  assert.strictEqual(st.variantStockCount.get(variantKey("rws", "large")), 2);
  assert.strictEqual(st.variantStockCount.get(variantKey("rws", "regular")), 2);
  assert.strictEqual(st.stockCount.get("tuscan"), 4);
});

test("a comma inside one dish's sizes stays with that dish", () => {
  const { st, variantKey } = run("left rws l4, r7, tpb 2");
  assert.strictEqual(st.variantStockCount.get(variantKey("rws", "large")), 4);
  assert.strictEqual(st.variantStockCount.get(variantKey("rws", "regular")), 7);
  assert.strictEqual(st.stockCount.get("tuscan"), 2);
});

test("pastas of one dish with commas stay with that dish", () => {
  const { st, variantKey } = run("left bolo luma 3, riga 5");
  assert.strictEqual(st.variantStockCount.get(variantKey("bolognese", "lumache")), 3);
  assert.strictEqual(st.variantStockCount.get(variantKey("bolognese", "rigatoni")), 5);
  assert.ok(!st.stockCount.has("extra_rigatoni"));
});

test("Spicy Rosso is on the order app and takes rosso / sr", () => {
  const { st } = run("left rosso 6, tpb 3");
  assert.strictEqual(st.stockCount.get("spicy_rosso"), 6);
  assert.strictEqual(run("left sr 0").st.soldOut.has("spicy_rosso"), true);
});

test("a word that is not a dish is reported, the rest still apply", () => {
  const { st, out } = run("left tpb 3, zzzdish 6, bolo 8");
  assert.strictEqual(st.stockCount.get("tuscan"), 3);
  assert.strictEqual(st.stockCount.get("bolognese"), 8);
  assert.match(out, /Not changed:\nzzzdish: not a dish on the order app/);
});

test("a typo in sizes skips only that dish", () => {
  const { st, out } = run("left rws x4, tpb 3");
  assert.ok(!st.variantStockCount.size);
  assert.strictEqual(st.stockCount.get("tuscan"), 3);
  assert.match(out, /Not changed/);
});

test("unknown single dish keeps the old message", () => {
  assert.match(run("left zzz 3").out, /Unknown item id "zzz"/);
});

test("not a stock command", () => {
  assert.strictEqual(stockBody("leftover soup"), null);
  assert.strictEqual(stockBody("left"), null);
  assert.strictEqual(stockBody("menu"), null);
});

test("numbers typed straight after the dish word, no space (sr6, tpb3, dbs5r3l)", () => {
  const { st, variantKey, out } = run("left sr6, tpb3, ragu17, bolog8, brocs1, chics0, dbs5r3l, rws r1 l2");
  assert.strictEqual(st.stockCount.get("spicy_rosso"), 6);
  assert.strictEqual(st.stockCount.get("tuscan"), 3);
  assert.strictEqual(st.stockCount.get("ragu"), 17);
  assert.strictEqual(st.stockCount.get("bolognese"), 8);
  assert.strictEqual(st.stockCount.get("pecorino_soup"), 1);
  assert.ok(st.soldOut.has("chicken_soup"));
  assert.strictEqual(st.variantStockCount.get(variantKey("dbs", "regular")), 5);
  assert.strictEqual(st.variantStockCount.get(variantKey("dbs", "large")), 3);
  assert.strictEqual(st.variantStockCount.get(variantKey("rws", "regular")), 1);
  assert.strictEqual(st.variantStockCount.get(variantKey("rws", "large")), 2);
  assert.ok(!/Not changed/.test(out));
});

test("Braised Lamb Shank takes ls / lamb", () => {
  assert.strictEqual(run("left ls 0").st.soldOut.has("braised_lamb_shank"), true);
  assert.strictEqual(run("left lamb 4").st.stockCount.get("braised_lamb_shank"), 4);
});

// ---- 16/12/2026: her group message after setstock ----
test("dishes named with two words are read whole", () => {
  const { st, out } = run("setstock bacon steak 20, coke original 11, coke zero 6, cream cloud 16, en ziero 0, a&w 16, muscat 15");
  assert.strictEqual(st.stockCount.get("bacon_steak"), 20);
  assert.strictEqual(st.stockCount.get("drink_coke_original"), 11);
  assert.strictEqual(st.stockCount.get("drink_coke_zero"), 6);
  assert.strictEqual(st.stockCount.get("drink_prebo_cream_cloud"), 16);
  assert.strictEqual(st.stockCount.get("drink_enziero_golden_apple_yuzu"), 0);
  assert.ok(st.soldOut.has("drink_enziero_golden_apple_yuzu"));
  assert.strictEqual(st.stockCount.get("drink_aw_rootbeer"), 16);
  assert.strictEqual(st.stockCount.get("drink_prebo_classic_muscat"), 15);
  assert.ok(!/Not changed/.test(out), out);
});

test("tbp and tpb both mean Tuscan Pork Braise", () => {
  const a = run("setstock tbp 7"); const b = run("setstock tpb 7");
  assert.strictEqual(a.st.stockCount.get("tuscan"), 7);
  assert.strictEqual(b.st.stockCount.get("tuscan"), 7);
});

test("her whole 18 item message changes every item and leaves nothing unchanged", () => {
  const { st, out } = run("setstock\nbacon steak 20, bp 0, ls 4, rws l5 r7, dbs l4 r8, tbp 7, ragu 18, bolog 11, bs 6, cs 4\nperrier 21, muscat 15, cream cloud 16, en ziero 0, eden 1, a&w 16, coke original 11, coke zero 6");
  assert.ok(!/Not changed/.test(out), out);
  assert.match(out, /updated \(18\)/);
  assert.strictEqual(st.stockCount.get("drink_coke_zero"), 6);
});

test("a whole dish at 0 also takes every size to 0, so no Large 2 stays under a sold out dish", () => {
  const { st, cmd, variantKey } = mk();
  cmd.run("dbs l2 r4");
  const out = cmd.run("dbs 0");
  assert.ok(st.soldOut.has("dbs"));
  assert.strictEqual(st.variantStockCount.get(variantKey("dbs", "large")), 0);
  assert.strictEqual(st.variantStockCount.get(variantKey("dbs", "regular")), 0);
  assert.match(out, /Every size is at 0 too/);
});

test("a whole pasta dish at 0 takes every pasta to 0", () => {
  const { st, cmd, variantKey } = mk();
  cmd.run("bolo luma 3 riga 5");
  cmd.run("bolo 0");
  assert.strictEqual(st.variantStockCount.get(variantKey("bolognese", "lumache")), 0);
  assert.strictEqual(st.variantStockCount.get(variantKey("bolognese", "rigatoni")), 0);
});

test("a whole dish number above 0 after a sold out brings the sizes back, and leaves other counts alone", () => {
  const { st, cmd, variantKey } = mk();
  cmd.run("rws l5 r7");
  cmd.run("rws 0");
  cmd.run("rws 10");
  assert.ok(!st.soldOut.has("rws"));
  assert.ok(!st.variantStockCount.has(variantKey("rws", "large")));
  assert.ok(!st.soldOutVariants.has(variantKey("rws", "large")));
  // a size with a real count is not touched
  const m = mk();
  m.cmd.run("rws l5 r0");
  m.cmd.run("rws 10");
  assert.strictEqual(m.st.variantStockCount.get(m.variantKey("rws", "large")), 5);
  assert.ok(!m.st.variantStockCount.has(m.variantKey("rws", "regular")));
});

test("a size closed with soldout stays closed when the whole dish is set above 0", () => {
  const { st, cmd, variantKey } = mk();
  st.soldOutVariants.add(variantKey("rws", "large"));
  cmd.run("rws 10");
  assert.ok(st.soldOutVariants.has(variantKey("rws", "large")));
});

test("counting both sizes replaces an older whole dish number", () => {
  const { st, variantKey } = run("left tpb 7");
  assert.strictEqual(st.stockCount.get("tuscan"), 7);
  const two = run("left tpb 7, tpb 6r 4l");
  assert.strictEqual(two.st.stockCount.has("tuscan"), false);
  assert.strictEqual(two.st.variantStockCount.get(two.variantKey("tuscan", "regular")), 6);
  assert.strictEqual(two.st.variantStockCount.get(two.variantKey("tuscan", "large")), 4);
});
