# Energy Monitor MVP

An end-to-end energy monitoring platform for multi-source buildings
(grid/NEPA + generator + solar): an ESP32 node clamps onto the incoming
cables, buffers readings through outages, and uploads them to Supabase;
a web dashboard shows live load, daily energy, source breakdown, and
alerts per site.

```
ESP32 + CT clamps ──WiFi──► Supabase (Postgres) ──► Installer dashboard
        │                        ▲
        └── flash buffer         └── simulator (test without hardware)
            (survives outages)
```

## Repo layout

| Folder | What it is |
|---|---|
| `backend/schema.sql` | Full database schema + demo data — run once in Supabase |
| `firmware/energy_node/` | Arduino sketch for the ESP32 node |
| `dashboard/` | Web dashboard (plain HTML/JS, no build step) |
| `simulator/` | Fake device — tests the whole pipeline with no hardware |

---

## Step 1 — Set up Supabase (10 minutes, free)

1. Create a free project at [supabase.com](https://supabase.com).
2. In the dashboard: **SQL Editor → New query**, paste ALL of
   `backend/schema.sql`, and click **Run**. Then do the same with
   `backend/upgrade1_roles.sql` (adds solar to House A + login
   accounts with installer/customer roles).
3. For easy demo sign-ups: **Authentication → Sign In / Providers →
   Email → turn OFF "Confirm email"**. (Turn it back on for real
   customers.)
3. Go to **Settings → API** and copy two values:
   - **Project URL** (like `https://abcdefg.supabase.co`)
   - **anon public key** (long string starting `eyJ...`)

The schema seeds two demo sites (**Demo House A**: grid + generator,
**Demo Shop B**: grid + solar) with device keys `demo-key-house-a` and
`demo-key-shop-b`. Delete these rows when you go live.

## Step 2 — Test the pipeline WITHOUT hardware

Requires [Node.js](https://nodejs.org) 18 or newer.

1. Open `simulator/simulate.js` and paste your URL + anon key at the top.
2. Fill in history so the charts have data, then stream live:

```
cd simulator
node simulate.js --backfill    # writes the last 24h of realistic data
node simulate.js               # keeps sending live readings every 20s
```

The simulator reproduces real Nigerian patterns: NEPA outages at set
hours, the generator taking over the load, and a solar day-curve.

## Step 3 — Run the dashboard

1. Open `dashboard/config.js` and paste your URL + anon key.
2. Serve the folder (opening index.html directly also works in most browsers):

```
cd dashboard
npx serve .        # then open the printed http://localhost:… address
```

You should see: stat tiles, two demo site cards, a "Grid down — running
on backup" alert during simulated outages, and the 24-hour per-source
chart (with a table view toggle).

## Step 4 — Build the hardware

### Parts (per node)

| Part | Purpose | Est. price |
|---|---|---|
| ESP32 dev board | Controller + WiFi | ₦4,000–10,000 |
| SCT-013-030 CT clamp ×2 | One per incoming source (grid, gen) | ₦3,000–8,000 each |
| ZMPT101B module (optional) | Real voltage → real power | ₦2,000–5,000 |
| 2× 10kΩ resistors + 10µF cap (per CT) | Bias divider | ₦500 |
| Quality 5V supply (HLK-PM01 class) | Must survive 160–260V swings | ₦2,000–4,000 |
| Breadboard + jumpers, enclosure | Assembly | ₦3,000 |

Use the **SCT-013-030** (voltage-output, built-in burden resistor). If
you can only find the SCT-013-000 (current output), add a 33Ω burden
resistor across its output and set `CT_CAL` to ~60.6 in `config.h`.

### Wiring (per CT channel)

The ESP32 ADC reads 0–3.3V only, so the CT's AC signal must be biased
to the middle of that range:

```
3.3V ──┬── 10kΩ ──┬── 10kΩ ──┬── GND
       │          │          │
       │       BIAS POINT  10µF cap (to GND)
       │       (~1.65V)
       │          │
       │          ├──── CT sleeve/ring contact
       │
CT tip (signal) ──────────────► GPIO 34  (channel 0)
```

- Channel 0 CT → GPIO 34, channel 1 CT → GPIO 35 (ADC1 pins only:
  32–39; ADC2 pins conflict with WiFi).
- Both CTs can share one bias divider.
- ZMPT101B (optional): VCC→3.3V, GND→GND, OUT→GPIO 32. Its input side
  connects to live+neutral — **mains voltage, use an enclosure**.
- Clip one CT around the **live wire only** (not the whole cable) of
  each incoming source at the changeover switch.

### Flash the firmware

1. Install [Arduino IDE](https://www.arduino.cc/en/software), then in
   **Boards Manager** install **esp32** (by Espressif).
2. **Library Manager**: install **EmonLib** (OpenEnergyMonitor).
3. Open `firmware/energy_node/energy_node.ino`, edit `config.h`
   (WiFi, Supabase URL + anon key, device key), select board
   **ESP32 Dev Module**, and upload.
4. Open Serial Monitor at 115200 baud — you should see `[read]` lines
   every minute and `[up] sent N reading(s)` when uploads succeed.

### Calibrate (the kettle test)

Without calibration the watt numbers are approximate. To calibrate a channel:

1. Plug a purely resistive load with a known rating (electric kettle,
   ~2000W) into the circuit that CT is clamped on, alone if possible.
2. Read the reported watts in the Serial Monitor.
3. Adjust: `new CT_CAL = old CT_CAL × (true watts ÷ reported watts)`.
4. Re-flash and confirm. Repeat per channel. If you fitted the
   ZMPT101B, do the same for `VOLTAGE_CAL` against a multimeter reading.

## How the pieces talk to each other

- **Firmware → cloud:** the device POSTs batches to the
  `ingest_readings` RPC. Its `device_key` is validated server-side, so
  the anon key alone can't write data for someone else's device.
- **Outages:** readings are appended to a flash file first and only
  deleted after a confirmed upload — router/NEPA failures lose nothing
  (~2 days of buffer). Readings taken before the clock syncs get their
  timestamps reconstructed at upload time.
- **Outage detection:** the server marks `last_seen` on every upload;
  the dashboard flags a site offline after 3 silent minutes, and flags
  "grid down, running on backup" when the grid CT reads ~0 while the
  generator/solar CT carries load. One clamp per source = ground-truth
  source attribution, no guesswork.
- **Dashboard:** reads small pre-aggregated views (`latest_readings`,
  `readings_5min`, `daily_usage`) so it stays fast as data grows.

## Known MVP shortcuts (fix before selling)

1. **Anyone with the anon key can READ all data** (RLS read policies
   are open). Add Supabase Auth + per-installer policies before real
   customers.
2. **TLS certificate is not validated** on the device
   (`client.setInsecure()`). Pin Supabase's root CA in production.
3. **Without the ZMPT101B**, power is `Irms × 230V` — an apparent-power
   estimate that can read 20–40% high on fridges/fans/ACs. Fit the
   voltage sensor before showing customers kWh they'd treat as billing.
4. WiFi only. For sites without reliable WiFi, add a SIM800L/A7670
   GSM module (the buffer-and-batch design already suits GSM).
5. `daily_usage` assumes ~1 reading/minute; if you change
   `REPORT_EVERY_MS`, update that view's divisor.
