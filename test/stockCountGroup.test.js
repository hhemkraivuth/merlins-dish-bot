const test = require("node:test");
const assert = require("node:assert");
const { isStockCount } = require("../stockCommand");

test("only stock counts are open to the order group", () => {
  for (const t of ["left dbs 1, cs 4", "setstock rws 0", "Left\ntpb 3"]) assert.ok(isStockCount(t), t);
  for (const t of ["left the keys downstairs", "soldout rws", "close 12/11", "promo 10", "dbs 1 left"]) assert.ok(!isStockCount(t), t);
});
