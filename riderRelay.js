// A rider fee typed in the private order group ("1/1" then "Order 001 rider 68") is passed to the back office, which
// logs it and writes the reply. The order app saves nothing itself, and customer chats never reach this.
const axios = require("axios");

const BOH_URL = "https://merlins-dish-backoffice-production.up.railway.app";

function isRiderMessage(text) {
  return String(text || "")
    .split("\n")
    .some((l) => /^\s*(order\s+#?\d.*\brider\b|rider\s+#?\d)/i.test(l));
}

async function relayRider(text, post = axios.post) {
  const token = String(process.env.ADMIN_API_TOKEN || "").trim();
  try {
    const res = await post(`${process.env.BOH_URL || BOH_URL}/api/bot/rider`, { text }, { headers: { "x-admin-token": token }, timeout: 20000 });
    return res.data.replies.join("\n\n");
  } catch (err) {
    console.error("Rider fee relay failed:", err.message);
    // A repeat replaces the earlier entry for that order, so sending it again is safe.
    return "I couldn't confirm that rider fee with the back office. Please send it again, a repeat never counts twice.";
  }
}

module.exports = { isRiderMessage, relayRider };
