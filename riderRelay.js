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

// A Grab menu screenshot sent to the order group. The back office reads it and sets the stock. Returns the reply, or
// null for any other photo so the group stays quiet.
async function relayGrabScreen(buffer, post = axios.post) {
  const token = String(process.env.ADMIN_API_TOKEN || "").trim();
  try {
    const res = await post(`${process.env.BOH_URL || BOH_URL}/api/bot/grab-screen`, { image: buffer.toString("base64"), mime: "image/jpeg" }, { headers: { "x-admin-token": token }, timeout: 45000, maxBodyLength: 6 * 1024 * 1024 });
    return res.data.replies.length ? res.data.replies.join("\n\n") : null;
  } catch (err) {
    console.error("Grab screenshot relay failed:", err.message);
    return "I couldn't read that picture just now. If it was your Grab menu, send it again or type: left dbs 1, cs 4";
  }
}

module.exports = { isRiderMessage, relayRider, relayGrabScreen };
