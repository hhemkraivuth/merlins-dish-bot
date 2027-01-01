const test = require("node:test");
const assert = require("node:assert");
const { isRiderMessage, relayRider } = require("../riderRelay");

test("only rider fee messages are picked up", () => {
  for (const t of ["1/1\nOrder 001 rider 68", "Order #001 rider fee 68thb", "rider 001 68"]) assert.ok(isRiderMessage(t), t);
  for (const t of ["ok 001", "001 50", "Setstock rws 0", "the rider is here", "rider note: lobby"]) assert.ok(!isRiderMessage(t), t);
});

test("the back office reply comes back to the group", async () => {
  const post = async () => ({ data: { replies: ["Rider fee logged"] } });
  assert.strictEqual(await relayRider("rider 001 68", post), "Rider fee logged");
});

test("a failure is said out loud", async () => {
  const post = async () => { throw new Error("down"); };
  assert.match(await relayRider("rider 001 68", post), /send it again/i);
});

test("a picture that is not a Grab screen gets no reply", async () => {
  const { relayGrabScreen } = require("../riderRelay");
  assert.strictEqual(await relayGrabScreen(Buffer.from("x"), async () => ({ data: { replies: [] } })), null);
  assert.strictEqual(await relayGrabScreen(Buffer.from("x"), async () => ({ data: { replies: ["done"] } })), "done");
});
