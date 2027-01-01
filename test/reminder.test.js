const test = require("node:test");
const assert = require("node:assert");
const { reminderText } = require("../scheduled-reminder");

const scheduledFor = { format: () => "17:00" };

test("reminder lists one item per line", () => {
  const text = reminderText("⏰ 1 HOUR TO DELIVERY", {
    orderId: "012", customerName: "Marcus Yeo", scheduledFor,
    itemsSummary: "1x Braised Lamb Shank  ฿480\n1x Bacon Steak  ฿95",
  });
  assert.strictEqual(text, "⏰ 1 HOUR TO DELIVERY\nDue today at 17:00\n#012 Marcus Yeo\n\nITEMS\n1x Braised Lamb Shank  ฿480\n1x Bacon Steak  ฿95");
});

test("no order number never prints undefined", () => {
  const text = reminderText("X", { customerName: "Marcus Yeo", scheduledFor, itemsSummary: "1x Bacon Steak  ฿95" });
  assert.ok(!text.includes("undefined") && !text.includes("#"));
});
