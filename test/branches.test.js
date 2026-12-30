const test = require("node:test");
const assert = require("node:assert");
process.env.SHOP_LAT = "13.731723629905922";
process.env.SHOP_LNG = "100.5616611163232";
const b = require("../branches");

test("Chan stays hidden until switched on", () => {
  b.state.chanOpen = false;
  assert.equal(b.openBranches().length, 1);
  assert.equal(b.nearest(b.CHAN.lat, b.CHAN.lng).branch.id, "asok");
});

test("delivery is measured from the closest open branch", () => {
  b.state.chanOpen = true;
  const atChan = b.nearest(b.CHAN.lat, b.CHAN.lng);
  assert.equal(atChan.branch.id, "chan");
  assert.ok(atChan.km < 0.01);
  assert.equal(b.nearest(13.7317, 100.5617).branch.id, "asok");
  b.state.chanOpen = false;
});
