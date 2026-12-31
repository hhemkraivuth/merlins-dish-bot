// Merlin's Dish branches. Chan stays hidden from customers until it is switched on (Shop Settings "branches").
const CHAN = { id: "chan", name: "Sathorn", lat: 13.712082, lng: 100.526159, mapUrl: "https://maps.app.goo.gl/1tmPayzRoFhDJ5mU8" };

const state = { chanOpen: false };

function km(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const asok = () => ({ id: "asok", name: "Asok", lat: parseFloat(process.env.SHOP_LAT), lng: parseFloat(process.env.SHOP_LNG) });
const openBranches = () => (state.chanOpen ? [asok(), CHAN] : [asok()]);

// The open branch closest to the pin, with the distance. null when no branch position is known.
function nearest(lat, lng) {
  let best = null;
  for (const b of openBranches()) {
    if (!Number.isFinite(b.lat) || !Number.isFinite(b.lng)) continue;
    const d = km(b.lat, b.lng, lat, lng);
    if (!best || d < best.km) best = { branch: b, km: d };
  }
  return best;
}

module.exports = { CHAN, state, nearest, openBranches };
