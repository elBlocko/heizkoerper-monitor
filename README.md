# Heizkörper-Monitor

Dashboard für die Vorlauftemperatur zur Wohnung (ein Sonoff SNZB-02LD über Home Assistant), gehostet auf Netlify. Ansichten: 24 h, 7 Tage, Monat, Jahr.

- `public/index.html` – Dashboard
- `netlify/functions/ingest.mjs` – `POST /api/ingest`, nimmt Werte von Home Assistant an (Header `Authorization: Bearer <INGEST_TOKEN>`)
- `netlify/functions/readings.mjs` – `GET /api/readings`, liefert Werte ans Dashboard (Header `x-view-key: <VIEW_KEY>`)
- `netlify/functions/alerts.mjs` – `/api/alerts`, verwaltet die Empfänger der Warn-Mails (Header `x-view-key: <VIEW_KEY>`)
- `netlify/lib/common.mjs` – gemeinsame Hilfen, u. a. Mailversand über Gmail

Die Schlüssel `INGEST_TOKEN`, `VIEW_KEY`, `GMAIL_USER` und `GMAIL_APP_PASSWORD` (Gmail-App-Passwort) stehen nur als Umgebungsvariablen in Netlify, nie im Repository. Gespeichert werden (Netlify Blobs) die Einzelwerte der letzten 7 Tage sowie Tageswerte (Min/Max/Mittel) für gut 13 Monate.


**Warn-Mails:** Liegen der aktuelle und der vorherige Messwert unter dem Grenzwert, geht eine Mail (BCC) an alle im Dashboard eingetragenen Adressen – höchstens einmal pro Kalendertag. Warnungen lassen sich im Dashboard abschalten (z. B. im Sommer).

**Therme (EMS-ESP-Gateway):** Home Assistant liest die Therme über das EMS-ESP-Gateway nur lesend aus (`homeassistant/ems-esp-rest.yaml`) und schickt Kessel-Vorlauf, Rücklauf und Warmwasser als zusätzliche Sensoren (`"alert": false`, lösen keine Warn-Mail aus) sowie den Zustand (Brenner, Leistung, Druck, Sollwerte, Servicecode) als `boiler` mit. Das Dashboard zeigt sie im Feld „Therme“ und als zusätzliche Linien im Verlauf; bleiben die Werte länger als 25 Minuten aus, erscheint ein Hinweis. Fällt das Gateway 10 Minuten aus, meldet Home Assistant das per ntfy.

**Außentemperatur:** Kommt bei jeder Messung von Open-Meteo (kostenlos, ohne Schlüssel). Der Ort steht nur in der Netlify-Variable `WEATHER_LOCATION` im Format `Breite,Länge,Name` – bewusst nicht im öffentlichen Repository.
