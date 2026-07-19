#pragma once
// ============================================================
// Energy Node — per-device configuration
// Edit this file for every device you flash.
// ============================================================

// ---------- WiFi ----------
#define WIFI_SSID "YourWifiName"
#define WIFI_PASS "YourWifiPassword"

// ---------- Supabase ----------
// Project URL + anon key: Supabase Dashboard -> Settings -> API
#define SUPABASE_URL      "https://YOUR-PROJECT.supabase.co"
#define SUPABASE_ANON_KEY "PASTE-YOUR-ANON-KEY-HERE"

// The device's secret key. Must match a row in the `devices` table.
// (The demo seed data creates 'demo-key-house-a' and 'demo-key-shop-b'.)
#define DEVICE_KEY "demo-key-house-a"

// ---------- CT current sensors ----------
// One clamp per incoming source, clipped at the changeover switch.
// Channel numbers here must match `sources.channel` in the database.
#define NUM_CHANNELS 2
static const int    CT_PINS[NUM_CHANNELS] = {34, 35};    // ADC1 pins only (32-39)
static const double CT_CAL[NUM_CHANNELS]  = {30.0, 30.0};
// CT_CAL for SCT-013-030 (1V out at 30A) is ~30.0.
// For SCT-013-000 with a burden resistor: cal = 2000 / burden_ohms
// (e.g. 33 ohm burden -> ~60.6). Fine-tune with the kettle test in README.

// Readings below this are treated as zero (CT + ADC noise floor).
#define CT_NOISE_FLOOR_A 0.10

// ---------- Voltage sensor (optional but recommended) ----------
// 0 = no ZMPT101B fitted: power is ESTIMATED as Irms x MAINS_VOLTAGE_FALLBACK
// 1 = ZMPT101B fitted: real power + true voltage are measured
#define HAS_VOLTAGE_SENSOR 0
#define VOLTAGE_PIN  32
#define VOLTAGE_CAL  550.0   // starting point for ZMPT101B; calibrate!
#define PHASE_CAL    1.7
#define MAINS_VOLTAGE_FALLBACK 230.0

// ---------- Timing ----------
#define SAMPLE_EVERY_MS  5000UL    // read sensors every 5 s
#define REPORT_EVERY_MS  60000UL   // store one averaged reading per minute
#define UPLOAD_RETRY_MS  30000UL   // retry pending uploads every 30 s

// ---------- Offline buffer ----------
#define BUFFER_FILE       "/readings.log"
#define BUFFER_MAX_BYTES  200000UL  // ~2 days of 2-channel minute data
#define UPLOAD_BATCH_MAX  30        // readings per upload request
