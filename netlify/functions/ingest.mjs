// Nimmt Messwerte von Home Assistant entgegen, speichert sie in Netlify Blobs
// und verschickt bei Auskühlung höchstens eine Warn-Mail pro Tag.
// Erwartet: POST /api/ingest, Header "Authorization: Bearer <INGEST_TOKEN>"
// Body: { "threshold": 30,
//         "sensors": [ { "id": "vorlauf", "name": "Vorlauf Wohnung", "temperature": 52.3, "battery": 95 },
//                      { "id": "kessel_vl", "name": "Kessel-Vorlauf", "temperature": 55.1, "alert": false } ],
//         "boiler": { "setflow": 56, "modulation": 34, "pressure": 1.6, "burner": "on", ... } }   // boiler optional
// Sensoren mit "alert": false lösen keine Warn-Mail aus (z. B. Rücklauf, Warmwasser aus dem EMS-Gateway).
import { alertMail } from "../lib/mail-templates.mjs";
import { json, safeEqual, openStore, fetchOutdoor, OUTDOOR_ID, dayKey, loadAlerts, loadAlertStatus, updateAlertStatus, sendMail, mailConfigured } from "../lib/common.mjs";

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 Tage Verlauf
const MAX_SENSORS = 20;
const MAX_DAYS = 400; // Tageswerte für gut 13 Monate
const CONFIRM_WINDOW_MS = 30 * 60 * 1000; // vorheriger Wert muss jünger als 30 Min. sein


// Zustand der Therme aus dem EMS-ESP-Gateway (über Home Assistant). Alles optional;
// unbekannte Felder werden verworfen, Zahlen auf sinnvolle Bereiche begrenzt.
function cleanBoiler(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const num = (v, lo, hi) => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n * 10) / 10 : null;
  };
  // EMS-ESP liefert Schalter je nach Einstellung als "on"/"off", true/false oder 1/0
  const bool = (v) => {
    if (v == null || v === "") return null;
    const s = String(v).toLowerCase();
    if (["on", "true", "1", "an", "ein"].includes(s)) return true;
    if (["off", "false", "0", "aus"].includes(s)) return false;
    return null;
  };
  const text = (v, n) => (v == null ? null : String(v).replace(/[^\p{L}\p{N} .:\-_/()]/gu, "").slice(0, n) || null);
  const out = {
    setflow: num(b.setflow, 0, 130),       // Soll-Vorlauf °C
    outdoor: num(b.outdoor, -40, 60),      // Außenfühler der Therme °C
    dhwset: num(b.dhwset, 0, 95),          // Warmwasser-Soll °C
    modulation: num(b.modulation, 0, 100), // Brennerleistung %
    pressure: num(b.pressure, 0, 6),       // Anlagendruck bar
    burner: bool(b.burner),
    heating: bool(b.heating),
    dhw_active: bool(b.dhw_active),
    servicecode: text(b.servicecode, 12),
    servicecode_no: num(b.servicecode_no, 0, 99999),
    message: text(b.message, 80),          // z. B. Wartungsmeldung
  };
  return Object.values(out).some((v) => v != null) ? out : null;
}

// Warnung, wenn der aktuelle UND der vorherige Messwert unter dem Grenzwert liegen
// (also seit mindestens einem Sendeintervall) – höchstens einmal pro Kalendertag.
async function checkAlert(store, sensors, threshold, history, ts) {
  if (threshold == null || !mailConfigured()) return;
  const alerts = await loadAlerts(store);
  if (!alerts.enabled || !alerts.recipients.length) return;
  const today = dayKey(ts);
  const status = await loadAlertStatus(store);
  if (status.lastAlertDay === today) return;

  const prev = history.length >= 2 ? history[history.length - 2] : null;
  const cold = sensors.filter((s) => {
    if (!s.alert || s.temperature >= threshold) return false;
    const p = prev && ts - prev.ts <= CONFIRM_WINDOW_MS ? prev.values[s.id] : undefined;
    return p != null && p < threshold;
  });
  if (!cold.length) return;

  try {
    await sendMail(alerts.recipients, alertMail({ sensors: cold, threshold, ts }));
    await updateAlertStatus(store, { lastAlertDay: today, lastAlertTs: ts, lastError: null });
  } catch (e) {
    await updateAlertStatus(store, { lastError: String(e.message || e).slice(0, 200) });
  }
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const token = Netlify.env.get("INGEST_TOKEN");
  if (!token) return json({ error: "INGEST_TOKEN nicht konfiguriert" }, 503);

  const auth = req.headers.get("authorization") || "";
  if (!safeEqual(auth, `Bearer ${token}`)) return json({ error: "Unauthorized" }, 401);

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Ungültiges JSON" }, 400);
  }

  if (!Array.isArray(body?.sensors) || body.sensors.length === 0 || body.sensors.length > MAX_SENSORS) {
    return json({ error: "sensors fehlt oder ungültig" }, 400);
  }

  const sensors = [];
  for (const s of body.sensors) {
    const id = String(s?.id ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40);
    const name = String(s?.name ?? id).slice(0, 40);
    const temperature = Number(s?.temperature);
    if (!id || !Number.isFinite(temperature) || temperature < -40 || temperature > 130) continue;
    const battery = Number.isFinite(Number(s?.battery)) ? Math.max(0, Math.min(100, Number(s.battery))) : null;
    if (sensors.some((x) => x.id === id)) continue;
    sensors.push({ id, name, temperature: Math.round(temperature * 10) / 10, battery, alert: s?.alert !== false });
  }
  if (sensors.length === 0) return json({ error: "Keine gültigen Messwerte" }, 400);
  const boiler = cleanBoiler(body.boiler);

  const threshold = Number.isFinite(Number(body.threshold)) ? Number(body.threshold) : null;
  const ts = Date.now();

  const store = openStore();
  const history = (await store.get("history", { type: "json" })) || [];
  const values = {};
  for (const s of sensors) values[s.id] = s.temperature;

  // Außentemperatur dazuholen – ein Fehler beim Wetterdienst darf nichts blockieren
  let outdoor = null;
  try { outdoor = await fetchOutdoor(); } catch {}
  if (outdoor) values[OUTDOOR_ID] = outdoor.temperature;
  history.push({ ts, values });
  const pruned = history.filter((h) => ts - h.ts <= MAX_AGE_MS);

  // Tageswerte (Min/Max/Mittel) für Monats- und Jahresansicht, ca. 13 Monate
  const daily = (await store.get("daily", { type: "json" })) || {};
  const day = dayKey(ts);
  const entry = daily[day] || (daily[day] = {});
  const dailyItems = sensors.map((s) => ({ id: s.id, t: s.temperature }));
  if (outdoor) dailyItems.push({ id: OUTDOOR_ID, t: outdoor.temperature });
  for (const { id, t } of dailyItems) {
    const e = entry[id] || { min: t, max: t, sum: 0, n: 0 };
    e.min = Math.min(e.min, t);
    e.max = Math.max(e.max, t);
    e.sum = Math.round((e.sum + t) * 10) / 10;
    e.n += 1;
    entry[id] = e;
  }
  for (const k of Object.keys(daily).sort().slice(0, -MAX_DAYS)) delete daily[k];

  await store.setJSON("history", pruned);
  await store.setJSON("daily", daily);
  const prevLatest = await store.get("latest", { type: "json" });
  // Fällt der Wetterdienst kurz aus, den letzten Außenwert (max. 1 Std. alt) weiter anzeigen
  let shownOutdoor = outdoor ? { ...outdoor, ts } : null;
  if (!shownOutdoor) {
    const po = prevLatest?.outdoor;
    if (po?.ts && ts - po.ts <= 60 * 60 * 1000) shownOutdoor = po;
  }
  // Letzter Stand der Therme bleibt erhalten, damit das Dashboard „keine Daten seit …“ zeigen kann
  const shownBoiler = boiler ? { ...boiler, ts } : prevLatest?.boiler ?? null;
  await store.setJSON("latest", { ts, threshold, sensors, outdoor: shownOutdoor, boiler: shownBoiler });

  // Ein Fehler beim Mailversand darf das Speichern der Messwerte nicht verhindern
  try { await checkAlert(store, sensors, threshold, pruned, ts); } catch {}

  return json({ ok: true, stored: sensors.length });
};

export const config = { path: "/api/ingest" };
