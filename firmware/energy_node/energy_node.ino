/*
 * ============================================================
 * Energy Node — ESP32 multi-source energy monitor (MVP)
 * ============================================================
 * What it does:
 *  - Reads 1-3 CT clamps (one per energy source at the changeover switch)
 *  - Optionally reads a ZMPT101B voltage sensor for real power
 *  - Averages samples into one reading per channel per minute
 *  - Buffers readings in flash (LittleFS) so NOTHING is lost when
 *    WiFi/router/NEPA goes down
 *  - Uploads batches to Supabase (ingest_readings RPC) when online
 *
 * Board:      ESP32 Dev Module (Arduino core 2.x or 3.x)
 * Libraries:  "EmonLib" by OpenEnergyMonitor (Library Manager)
 *             WiFi / HTTPClient / LittleFS ship with the ESP32 core
 *
 * Buffer line format (one reading per line):
 *   channel,epoch_ts,millis_at_capture,irms,power_w,voltage
 * epoch_ts is 0 if the clock wasn't synced yet; it is reconstructed
 * from millis_at_capture at upload time (upload requires being online,
 * which means NTP has synced by then).
 */

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <time.h>
#include "EmonLib.h"
#include "config.h"

EnergyMonitor emon[NUM_CHANNELS];

// Accumulators for the current report interval
double sumIrms[NUM_CHANNELS];
double sumPower[NUM_CHANNELS];
double sumVolts[NUM_CHANNELS];
int    sampleCount = 0;

unsigned long lastSampleMs  = 0;
unsigned long lastReportMs  = 0;
unsigned long lastUploadMs  = 0;
unsigned long lastWifiTryMs = 0;

// ------------------------------------------------------------
// Time helpers
// ------------------------------------------------------------
bool timeSynced() {
  return time(nullptr) > 1600000000; // any date after Sep 2020 = synced
}

// ------------------------------------------------------------
// WiFi
// ------------------------------------------------------------
void maintainWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  unsigned long now = millis();
  if (now - lastWifiTryMs < 15000UL && lastWifiTryMs != 0) return;
  lastWifiTryMs = now;
  Serial.println("[wifi] connecting...");
  WiFi.disconnect();
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

// ------------------------------------------------------------
// Sensor sampling
// ------------------------------------------------------------
void sampleSensors() {
  for (int ch = 0; ch < NUM_CHANNELS; ch++) {
#if HAS_VOLTAGE_SENSOR
    // 20 half-cycles at 50 Hz ~= 200 ms per channel
    emon[ch].calcVI(20, 2000);
    double irms  = emon[ch].Irms;
    double volts = emon[ch].Vrms;
    double power = emon[ch].realPower;
    if (irms < CT_NOISE_FLOOR_A) { irms = 0; power = 0; }
    if (power < 0) power = 0;
    sumVolts[ch] += volts;
#else
    double irms = emon[ch].calcIrms(1480); // ~1480 samples ~= 300 ms
    if (irms < CT_NOISE_FLOOR_A) irms = 0;
    double power = irms * MAINS_VOLTAGE_FALLBACK; // apparent-power estimate
    sumVolts[ch] += 0;
#endif
    sumIrms[ch]  += irms;
    sumPower[ch] += power;
  }
  sampleCount++;
}

// ------------------------------------------------------------
// Flash buffer (store-and-forward)
// ------------------------------------------------------------
void appendReadingLine(int ch, double irms, double power, double volts) {
  time_t epoch = timeSynced() ? time(nullptr) : 0;

  char line[96];
#if HAS_VOLTAGE_SENSOR
  snprintf(line, sizeof(line), "%d,%ld,%lu,%.3f,%.1f,%.1f\n",
           ch, (long)epoch, (unsigned long)millis(), irms, power, volts);
#else
  snprintf(line, sizeof(line), "%d,%ld,%lu,%.3f,%.1f,\n",
           ch, (long)epoch, (unsigned long)millis(), irms, power);
#endif

  File f = LittleFS.open(BUFFER_FILE, FILE_APPEND);
  if (!f) { Serial.println("[buf] ERROR: cannot open buffer"); return; }
  f.print(line);
  f.close();
}

// Drop the oldest ~25% of the buffer if it outgrows BUFFER_MAX_BYTES.
void trimBufferIfNeeded() {
  File f = LittleFS.open(BUFFER_FILE, FILE_READ);
  if (!f) return;
  size_t size = f.size();
  if (size <= BUFFER_MAX_BYTES) { f.close(); return; }

  Serial.printf("[buf] trimming buffer (%u bytes)\n", (unsigned)size);
  f.seek(size / 4);
  f.readStringUntil('\n'); // align to next full line

  File t = LittleFS.open("/readings.tmp", FILE_WRITE);
  if (!t) { f.close(); return; }
  uint8_t chunk[512];
  while (f.available()) {
    size_t n = f.read(chunk, sizeof(chunk));
    t.write(chunk, n);
  }
  f.close();
  t.close();
  LittleFS.remove(BUFFER_FILE);
  LittleFS.rename("/readings.tmp", BUFFER_FILE);
}

void recordAverages() {
  if (sampleCount == 0) return;
  for (int ch = 0; ch < NUM_CHANNELS; ch++) {
    double irms  = sumIrms[ch]  / sampleCount;
    double power = sumPower[ch] / sampleCount;
    double volts = sumVolts[ch] / sampleCount;
    appendReadingLine(ch, irms, power, volts);
    Serial.printf("[read] ch%d  %.2f A  %.0f W\n", ch, irms, power);
    sumIrms[ch] = sumPower[ch] = sumVolts[ch] = 0;
  }
  sampleCount = 0;
  trimBufferIfNeeded();
}

// ------------------------------------------------------------
// Upload
// ------------------------------------------------------------
// Reads up to UPLOAD_BATCH_MAX lines, POSTs them, and on success
// rewrites the buffer with only the remaining lines.
void tryUpload() {
  if (WiFi.status() != WL_CONNECTED || !timeSynced()) return;

  File f = LittleFS.open(BUFFER_FILE, FILE_READ);
  if (!f || f.size() == 0) { if (f) f.close(); return; }

  String payload = "{\"p_device_key\":\"" DEVICE_KEY "\",\"p_readings\":[";
  int    batched   = 0;
  size_t consumed  = 0;   // bytes of the file included in this batch
  time_t nowEpoch  = time(nullptr);
  unsigned long nowMs = millis();

  while (f.available() && batched < UPLOAD_BATCH_MAX) {
    String line = f.readStringUntil('\n');
    consumed = f.position();
    if (line.length() < 5) continue;

    int ch; long epoch; unsigned long ms; float irms, power;
    char voltStr[16] = "";
    // voltage field may be empty -> parse it as a trailing string
    int n = sscanf(line.c_str(), "%d,%ld,%lu,%f,%f,%15s",
                   &ch, &epoch, &ms, &irms, &power, voltStr);
    if (n < 5) continue;

    // Reading taken before NTP synced: reconstruct its timestamp from
    // how long ago (in millis) it was captured. Wraps after ~49 days
    // offline, which is beyond the buffer window anyway.
    if (epoch == 0) epoch = nowEpoch - (long)((nowMs - ms) / 1000UL);

    if (batched > 0) payload += ",";
    payload += "{\"ch\":" + String(ch) +
               ",\"ts\":" + String((long)epoch) +
               ",\"i\":"  + String(irms, 3) +
               ",\"p\":"  + String(power, 1);
    if (voltStr[0] != '\0' && voltStr[0] != ',') {
      payload += ",\"v\":" + String(voltStr);
    }
    payload += "}";
    batched++;
  }
  bool moreLeft = f.available();
  f.close();
  payload += "]}";

  if (batched == 0) return;

  WiFiClientSecure client;
  client.setInsecure(); // MVP: skip cert validation. Pin the cert before production.
  HTTPClient http;
  http.setTimeout(15000);
  http.begin(client, String(SUPABASE_URL) + "/rest/v1/rpc/ingest_readings");
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_ANON_KEY);
  http.addHeader("Authorization", "Bearer " SUPABASE_ANON_KEY);

  int code = http.POST(payload);
  http.end();

  if (code >= 200 && code < 300) {
    Serial.printf("[up] sent %d reading(s)\n", batched);
    // Remove the uploaded bytes from the front of the buffer.
    File src = LittleFS.open(BUFFER_FILE, FILE_READ);
    File dst = LittleFS.open("/readings.tmp", FILE_WRITE);
    if (src && dst) {
      src.seek(consumed);
      uint8_t chunk[512];
      while (src.available()) {
        size_t nb = src.read(chunk, sizeof(chunk));
        dst.write(chunk, nb);
      }
    }
    if (src) src.close();
    if (dst) dst.close();
    LittleFS.remove(BUFFER_FILE);
    LittleFS.rename("/readings.tmp", BUFFER_FILE);
    if (moreLeft) lastUploadMs = 0; // upload next batch on the next loop pass
  } else {
    Serial.printf("[up] failed, HTTP %d (will retry)\n", code);
  }
}

// ------------------------------------------------------------
// Arduino lifecycle
// ------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== Energy Node starting ===");

  // EmonLib assumes a 10-bit ADC; make the ESP32 match.
  analogReadResolution(10);

  for (int ch = 0; ch < NUM_CHANNELS; ch++) {
    emon[ch].current(CT_PINS[ch], CT_CAL[ch]);
#if HAS_VOLTAGE_SENSOR
    emon[ch].voltage(VOLTAGE_PIN, VOLTAGE_CAL, PHASE_CAL);
#endif
    sumIrms[ch] = sumPower[ch] = sumVolts[ch] = 0;
  }

  if (!LittleFS.begin(true)) {
    Serial.println("[fs] ERROR: LittleFS mount failed");
  }

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  configTime(0, 0, "pool.ntp.org", "time.google.com"); // store UTC

  lastSampleMs = lastReportMs = millis();
}

void loop() {
  unsigned long now = millis();

  maintainWiFi();

  if (now - lastSampleMs >= SAMPLE_EVERY_MS) {
    lastSampleMs = now;
    sampleSensors();
  }

  if (now - lastReportMs >= REPORT_EVERY_MS) {
    lastReportMs = now;
    recordAverages();
    lastUploadMs = 0; // push fresh data immediately
  }

  if (now - lastUploadMs >= UPLOAD_RETRY_MS || lastUploadMs == 0) {
    lastUploadMs = now;
    tryUpload();
  }

  delay(20);
}
