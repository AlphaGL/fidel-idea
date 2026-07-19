/*
 * ============================================================
 * Device simulator — test the whole pipeline WITHOUT hardware
 * ============================================================
 * Pretends to be the two demo ESP32 nodes and pushes realistic
 * Nigerian energy patterns (NEPA outages, generator takeover,
 * solar day-curve) into Supabase via the same ingest_readings
 * RPC the real firmware uses.
 *
 * Usage (Node 18+, no npm install needed):
 *   1. Put your Supabase URL + anon key below.
 *   2. node simulate.js --backfill   # fill the last 24h of history
 *   3. node simulate.js              # then stream live readings
 */

const SUPABASE_URL = "https://tvqyielvvwjudhfkfslb.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_yoNgPG2_sAxE-A1ZBsquQA_Rak0gbp9";

// Matches the demo seed data in backend/schema.sql
const DEVICES = [
  {
    key: "demo-key-house-a",
    label: "House A",
    channels: [
      { ch: 0, kind: "grid" },
      { ch: 1, kind: "generator" },
      { ch: 2, kind: "solar" },
    ],
    baseLoadW: 350, // fridge, fans, TV, lights
    peakLoadW: 1400,
  },
  {
    key: "demo-key-shop-b",
    label: "Shop B",
    channels: [
      { ch: 0, kind: "grid" },
      { ch: 1, kind: "solar" },
    ],
    baseLoadW: 200,
    peakLoadW: 900,
  },
];

const LIVE_INTERVAL_S = 20;     // send a reading every 20 s when live
const BACKFILL_STEP_S = 60;     // 1-minute resolution for history
const VOLTAGE_NOMINAL = 228;    // NEPA voltage wobbles around this

// ------------------------------------------------------------
// Pattern generation
// ------------------------------------------------------------

// Deterministic-ish NEPA schedule: a few outages per day, per device.
function gridIsUp(deviceIndex, date) {
  const h = date.getHours() + date.getMinutes() / 60;
  // House A: outages ~7-9am and ~6-9pm. Shop B: outage ~1-3pm.
  const outages = deviceIndex === 0 ? [[7, 9], [18, 21]] : [[13, 15]];
  return !outages.some(([a, b]) => h >= a && h < b);
}

function solarFactor(date) {
  const h = date.getHours() + date.getMinutes() / 60;
  if (h < 6.5 || h > 18.5) return 0;
  return Math.sin(((h - 6.5) / 12) * Math.PI); // sunrise->noon->sunset curve
}

function buildingLoadW(dev, date) {
  const h = date.getHours() + date.getMinutes() / 60;
  // Evening peak, quiet overnight
  let demand = dev.baseLoadW;
  if (h >= 18 && h <= 23) demand += (dev.peakLoadW - dev.baseLoadW) * 0.9;
  else if (h >= 12 && h < 18) demand += (dev.peakLoadW - dev.baseLoadW) * 0.4;
  else if (h >= 6 && h < 12) demand += (dev.peakLoadW - dev.baseLoadW) * 0.3;
  return demand * (0.9 + Math.random() * 0.2); // +/-10% noise
}

// Returns one reading per channel for this device at this moment.
// Solar serves the load first; grid (or the generator during an
// outage) carries whatever remains.
function readingsAt(devIndex, dev, date) {
  const demand = buildingLoadW(dev, date);
  const up = gridIsUp(devIndex, date);
  const ts = Math.floor(date.getTime() / 1000);

  const hasSolar = dev.channels.some((c) => c.kind === "solar");
  const solarCap = hasSolar ? solarFactor(date) * dev.peakLoadW * 0.8 : 0;
  const solarW = Math.min(solarCap, demand * 0.7); // solar covers up to 70%
  const remainder = Math.max(demand - solarW, 0);

  const out = [];
  for (const c of dev.channels) {
    let p = 0;
    let v = null;
    if (c.kind === "grid") {
      p = up ? remainder : 0;
      v = up ? VOLTAGE_NOMINAL + (Math.random() * 16 - 8) : 0;
    } else if (c.kind === "generator") {
      p = up ? 0 : remainder * 1.05; // gen carries what solar can't, during outage
      v = up ? 0 : 225 + (Math.random() * 6 - 3);
    } else if (c.kind === "solar") {
      p = solarW;
      v = p > 10 ? 230 + (Math.random() * 4 - 2) : 0;
    }
    const irms = p > 0 ? p / (v || VOLTAGE_NOMINAL) : 0;
    out.push({
      ch: c.ch,
      ts,
      i: Number(irms.toFixed(3)),
      p: Number(p.toFixed(1)),
      v: v === null ? undefined : Number(v.toFixed(1)),
    });
  }
  return out;
}

// ------------------------------------------------------------
// Upload
// ------------------------------------------------------------
async function ingest(deviceKey, readings) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/ingest_readings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify({ p_device_key: deviceKey, p_readings: readings }),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json(); // number of rows inserted
}

// ------------------------------------------------------------
// Modes
// ------------------------------------------------------------
// Optional filters, e.g. to backfill ONLY a newly added channel
// without duplicating existing data:
//   node simulate.js --backfill --device house --ch 2
const ARGS = process.argv.slice(2);
const argVal = (name) => {
  const i = ARGS.indexOf(name);
  return i >= 0 && ARGS[i + 1] !== undefined ? ARGS[i + 1] : null;
};
const DEVICE_FILTER = (argVal("--device") || "").toLowerCase();
const CH_FILTER = argVal("--ch") === null ? null : Number(argVal("--ch"));

function applyFilters(devIndex, dev, date) {
  let rows = readingsAt(devIndex, dev, date);
  if (CH_FILTER !== null) rows = rows.filter((r) => r.ch === CH_FILTER);
  return rows;
}

function deviceIncluded(dev) {
  return !DEVICE_FILTER || dev.label.toLowerCase().includes(DEVICE_FILTER);
}

async function backfill() {
  const end = Date.now();
  const start = end - 24 * 3600 * 1000;
  for (let di = 0; di < DEVICES.length; di++) {
    const dev = DEVICES[di];
    if (!deviceIncluded(dev)) continue;
    let batch = [];
    let sent = 0;
    for (let t = start; t <= end; t += BACKFILL_STEP_S * 1000) {
      batch.push(...applyFilters(di, dev, new Date(t)));
      if (batch.length >= 500) {
        sent += await ingest(dev.key, batch);
        batch = [];
        process.stdout.write(`\r[backfill] ${dev.label}: ${sent} readings`);
      }
    }
    if (batch.length) sent += await ingest(dev.key, batch);
    console.log(`\r[backfill] ${dev.label}: ${sent} readings ✓`);
  }
  console.log("[backfill] done — open the dashboard.");
}

async function live() {
  console.log(`[live] sending readings every ${LIVE_INTERVAL_S}s — Ctrl+C to stop`);
  const tick = async () => {
    const now = new Date();
    for (let di = 0; di < DEVICES.length; di++) {
      const dev = DEVICES[di];
      if (!deviceIncluded(dev)) continue;
      try {
        const r = readingsAt(di, dev, now);
        await ingest(dev.key, r);
        const total = r.reduce((s, x) => s + x.p, 0);
        console.log(
          `[live] ${now.toLocaleTimeString()} ${dev.label}: ${total.toFixed(0)} W ` +
          r.map((x) => `ch${x.ch}=${x.p}W`).join(" ")
        );
      } catch (e) {
        console.error(`[live] ${dev.label} upload failed:`, e.message);
      }
    }
  };
  await tick();
  setInterval(tick, LIVE_INTERVAL_S * 1000);
}

// ------------------------------------------------------------
if (SUPABASE_URL.includes("YOUR-PROJECT")) {
  console.error("Edit simulate.js first: set SUPABASE_URL and SUPABASE_ANON_KEY.");
  process.exit(1);
}
if (process.argv.includes("--backfill")) {
  backfill().catch((e) => { console.error(e); process.exit(1); });
} else {
  live();
}
