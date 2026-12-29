/**
 * WETTERSTATION – DASHBOARD  (wetter.js)
 *
 * Aufgaben dieser Datei:
 *   - alle paar Sekunden per XHR die Messwerte von wetter.php?api=1 holen
 *   - die Werte als 7-Segment-Ziffern (SVG) in die Kacheln zeichnen
 *   - Kompass, Wetterszene und Mondphase als SVG zeichnen
 *   - Uhr/Datum (lokale Browserzeit) und Statusanzeigen pflegen
 *   - Bedienung: m/s <-> km/h und W/m² <-> lux per Klick, Ansicht außen/innen per Klick, Design hell/dunkel
 *
 * Aufbau
 *    1. Einstellungen und Hilfsfunktionen
 *    2. Zustand
 *    3. 7-Segment-Ziffern
 *    4. Kompass
 *    5. Mondphase
 *    6. Wetterszene
 *    7. Messwerte darstellen
 *    8. Statusanzeigen (Verbindung, Aktualisierung, Statusleiste)
 *    9. Einheiten-Umschalter (m/s <-> km/h, W/m² <-> lux)
 *   10. Ansicht außen/innen
 *   11. Uhr und Datum
 *   12. Datenabruf per XHR
 *   13. Design hell/dunkel
 *   14. Start
 *
 * Erwartete Werte in der JSON-Antwort ("values"): temp, humidity, dew_point, feels_like,
 * wind_dir, wind_avg, wind_gust, rain_rate, rain_total, rain_today, rain_rising, pressure, uv, lux,
 * sunlight, battery, battery_v  (null = nicht vorhanden).
 * Zusätzlich "indoor" (Innensensor): ok, temp, humidity, battery, battery_v, age, stale_after, rssi, error.
 */
(() => {
  'use strict';

  /* ===================================================================
   *  1. EINSTELLUNGEN UND HILFSFUNKTIONEN
   * =================================================================== */

  // Einstellungen kommen aus wetter.php als JSON-Block (<script type="application/json" id="dash-config">).
  // Als reine Daten brauchen sie kein Inline-Skript und passen zur strengen Content-Security-Policy.
  function readConfig() {
    try { return JSON.parse(document.getElementById('dash-config').textContent) || {}; }
    catch (e) { return {}; }
  }
  const CFG = Object.assign({ refresh: 8, api: '?api=1', staleAfter: 300, deviceId: 200 }, readConfig());
  // Einstellungen der Wetterszene (config_wetter.php, Abschnitt 'scene'); hier nur Rückfallwerte
  const SCENE_CFG = Object.assign(
    { humidityLimit: 90, latitude: null, longitude: null, clearIndex: 0.70, denseIndex: 0.35 }, CFG.scene || {});
  CFG.refresh = Math.max(2, Number(CFG.refresh) || 8);         // nie schneller als alle 2 Sekunden abrufen

  const $  = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const stage = $('#stage');

  /** Zahl mit führender Null: 7 -> "07" */
  const pad2 = (n) => String(n).padStart(2, '0');

  /** Text HTML-/SVG-sicher machen (für Werte, die per innerHTML eingesetzt werden). */
  const esc = (s) => String(s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** Dauer in Sekunden als kurzer Text: "9 s", "4 min", "2 h". */
  const fmtAge = (s) => (s < 60 ? Math.round(s) + ' s'
    : s < 3600 ? Math.round(s / 60) + ' min' : Math.round(s / 3600) + ' h');

  /** Zahl als Text mit fester Nachkommastellenzahl; null, wenn kein gültiger Wert. */
  function formatNumber(v, dec) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean' || !isFinite(+v)) return null;
    let n = +v;
    if (Math.abs(n) < Math.pow(10, -dec) / 2) n = 0;     // verhindert "-0.0"
    return n.toFixed(dec);
  }

  /** Lesen/Schreiben im Browserspeicher, ohne bei gesperrtem Speicher abzustürzen. */
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* Speicher nicht verfügbar */ } },
  };

  /* ===================================================================
   *  2. ZUSTAND
   * =================================================================== */
  const state = {
    last: null,        // letzte erfolgreiche Antwort von wetter.php?api=1
    fetchedAt: 0,      // Zeitpunkt (ms) dieser Antwort
    error: null,       // Fehlertext des letzten Abrufs (null = alles gut)
    windUnit: 'ms',    // 'ms' oder 'kmh' (per Klick umschaltbar)
    sunUnit: 'wm2',    // 'wm2' (W/m²) oder 'lux' (per Klick umschaltbar)
    view: 'out',       // 'out' = Außenwerte, 'in' = Innenwerte (Temperatur, Luftfeuchte, Batterie)
    indoor: null,      // Innensensor aus der letzten Antwort (siehe "indoor" in der JSON)
    indoorAt: 0,       // Zeitpunkt (ms), zu dem "indoor" zuletzt ankam
    reachable: false,  // kam beim letzten Abruf eine lesbare Antwort vom Server?
    pollTimer: null,   // Timer für den nächsten Abruf
    moonKey: '',       // merkt sich, wann die Mondphase zuletzt gezeichnet wurde
    plantKey: '',      // merkt sich, wann die Sonnenblume zuletzt gezeichnet wurde
  };

  /** Prüft, ob eine Server-Antwort die erwartete Form hat (verhindert Abstürze bei kaputten Antworten). */
  const isPayload = (d) => !!d && d.ok === true && typeof d.values === 'object' && d.values !== null &&
    typeof d.meta === 'object' && d.meta !== null;

  /** Das Gerät (bthomedevice), dessen Zeitstempel angezeigt wird. */
  const deviceOf = (d) =>
    (d.devices || []).find((x) => x.id === CFG.deviceId) || (d.devices || [])[0] || {};

  /* ===================================================================
   *  3. 7-SEGMENT-ZIFFERN (SVG)
   *  Jede Ziffer besteht aus sieben Segmenten a–g:
   *       a
   *     f   b
   *       g
   *     e   c
   *       d
   * =================================================================== */

  // Maße einer Ziffer in SVG-Einheiten: T = Segmentdicke, W/H = Breite/Höhe,
  // G = Lücke zwischen Segmenten, GAP = Abstand zwischen Zeichen, SMALL = Maßstab der kleinen Nachkommastelle
  const T = 9, W = 50, H = 90, G = 1.4, GAP = 10, SMALL = 0.72;

  // Sechseck-Punkte eines waagerechten (hb) bzw. senkrechten (vb) Segments
  const hb = (x, y, l) => `${x},${y} ${x + T / 2},${y - T / 2} ${x + l - T / 2},${y - T / 2} ${x + l},${y} ${x + l - T / 2},${y + T / 2} ${x + T / 2},${y + T / 2}`;
  const vb = (x, y, l) => `${x},${y} ${x + T / 2},${y + T / 2} ${x + T / 2},${y + l - T / 2} ${x},${y + l} ${x - T / 2},${y + l - T / 2} ${x - T / 2},${y + T / 2}`;
  const hLen = W - T - 2 * G, vLen = H / 2 - T / 2 - 2 * G;

  const SEGMENT_POINTS = {
    a: hb(T / 2 + G, T / 2, hLen),
    g: hb(T / 2 + G, H / 2, hLen),
    d: hb(T / 2 + G, H - T / 2, hLen),
    f: vb(T / 2, T / 2 + G, vLen),
    b: vb(W - T / 2, T / 2 + G, vLen),
    e: vb(T / 2, H / 2 + G, vLen),
    c: vb(W - T / 2, H / 2 + G, vLen),
  };

  // Welche Segmente leuchten bei welcher Ziffer
  const DIGITS = {
    0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg',
    5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg',
  };

  const glyph = (segments) =>
    [...segments].map((k) => `<polygon points="${SEGMENT_POINTS[k]}"/>`).join('');

  /**
   * Baut aus einem Text wie "-2.2", "10:25:40", "22·12·2026" oder "148°" ein SVG.
   * Unterstützte Zeichen: 0-9, "-", "." (Dreieck als Dezimalpunkt), ":", "·" (Punkt
   * unten, Datumstrenner), "°", Leerzeichen.
   *
   * @param {string}  str        darzustellender Text
   * @param {boolean} smallTenth Ziffer nach dem Dezimalpunkt kleiner und unten bündig
   * @param {string}  unit       Einheit, klein und zentriert über der kleinen Nachkommastelle
   * @param {boolean} hint       gepunktete Linie unter der Einheit (Hinweis "anklickbar")
   */
  function seg(str, smallTenth, unit, hint) {
    let x = 0, out = '', afterDot = false, tenthCx = null;

    for (const ch of String(str)) {
      if (ch === '.') {                                   // Dezimalpunkt als kleines Dreieck
        out += `<polygon points="${x},${H} ${x + 11},${H} ${x + 5.5},${H - 10}"/>`;
        x += 11 + GAP; afterDot = true; continue;
      }
      if (ch === ':') {                                   // Doppelpunkt der Uhrzeit
        out += `<rect x="${x + 2}" y="${H * 0.3}" width="9" height="9"/><rect x="${x + 2}" y="${H * 0.64}" width="9" height="9"/>`;
        x += 13 + GAP; continue;
      }
      if (ch === '·') {                                   // Trenner im Datum
        out += `<rect x="${x + 2}" y="${H - 10}" width="10" height="10"/>`;
        x += 14 + GAP; continue;
      }
      if (ch === '°') {                                   // Gradzeichen (Windrichtung)
        out += `<circle cx="${x + 11}" cy="13" r="9" fill="none" stroke="currentColor" stroke-width="5"/>`;
        x += 24 + GAP; continue;
      }
      if (ch === ' ') { x += W / 2; continue; }

      const segments = ch === '-' ? 'g' : DIGITS[ch];     // Minus = nur Mittelsegment
      if (segments === undefined) continue;               // unbekanntes Zeichen überspringen

      if (afterDot && smallTenth) {                       // kleine Nachkommastelle, unten bündig
        out += `<g transform="translate(${x} ${H * (1 - SMALL)}) scale(${SMALL})">${glyph(segments)}</g>`;
        tenthCx = x + (W * SMALL) / 2;                    // Mitte merken (für die Einheit)
        x += W * SMALL + GAP;
      } else {                                            // normale Ziffer
        out += `<g transform="translate(${x} 0)">${glyph(segments)}</g>`;
        x += W + GAP;
      }
    }

    const width = Math.max(1, x - GAP);

    if (unit) {
      // Schriftgröße je Einheitenlänge, damit sie über die kleine Ziffer passt
      const fontSize = unit.length <= 2 ? 24 : unit.length === 3 ? 19 : 16;
      const above = tenthCx !== null;                     // sonst: über dem Zahlenende
      const tx = above ? tenthCx : width;
      const ty = above ? H * (1 - SMALL) - 4.5 : -4;
      out += `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" font-size="${fontSize}" font-weight="700" text-anchor="${above ? 'middle' : 'end'}">${esc(unit)}</text>`;
      if (hint) {
        const tw = fontSize * 0.56 * unit.length;
        out += `<line x1="${(above ? tx - tw / 2 : tx - tw).toFixed(1)}" x2="${(above ? tx + tw / 2 : tx).toFixed(1)}" y1="${(ty + 3).toFixed(1)}" y2="${(ty + 3).toFixed(1)}" stroke="currentColor" stroke-width="1.3" stroke-dasharray="1.6 2.6"/>`;
      }
    }
    return `<svg viewBox="0 0 ${width} ${H}" aria-hidden="true">${out}</svg>`;
  }

  /** Setzt die Ziffern in ein Element – nur wenn sich Text oder Einheit geändert haben. */
  function setSeg(el, str, small, unit, hint) {
    const key = str + '|' + (small ? 1 : 0) + '|' + (unit || '');
    if (el._key === key) return;
    el._key = key;
    el.innerHTML = seg(str, small, unit, hint);
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', String(str).replace(/-/g, '–'));
  }

  /* ===================================================================
   *  4. KOMPASS
   *  Der Pfeil wandert auf einer Ellipse (RX/RY um CX/CY) und zeigt nach außen.
   * =================================================================== */
  const COMPASS = { cx: 335, cy: 200, rx: 288, ry: 152 };

  /** Zeichnet die kleinen Punkte auf dem Ring (alle 22,5°, außer an N/O/S/W). */
  function buildCompassTicks() {
    const group = $('#ticks');
    if (!group) return;
    for (let a = 0; a < 360; a += 22.5) {
      if (a % 90 === 0) continue;
      const r = a * Math.PI / 180;
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', (COMPASS.cx + 305 * Math.sin(r)).toFixed(1));
      dot.setAttribute('cy', (COMPASS.cy - 165 * Math.cos(r)).toFixed(1));
      dot.setAttribute('r', a % 45 === 0 ? 6 : 4);
      group.appendChild(dot);
    }
  }

  /** Stellt den Pfeil auf die Windrichtung ein (Grad, 0 = Nord); ohne Wert wird er versteckt. */
  function setCompassArrow(deg) {
    const arrow = $('#arrow');
    if (!arrow) return;
    if (deg === null || !isFinite(+deg)) { arrow.style.display = 'none'; return; }
    const a = (((+deg) % 360) + 360) % 360, r = a * Math.PI / 180;
    arrow.style.display = '';
    arrow.setAttribute('transform',
      `translate(${(COMPASS.cx + COMPASS.rx * Math.sin(r)).toFixed(1)} ${(COMPASS.cy - COMPASS.ry * Math.cos(r)).toFixed(1)}) rotate(${a.toFixed(1)})`);
  }

  /* ===================================================================
   *  5. MONDPHASE
   *  Wird aus dem Kalender berechnet (nicht aus Sensordaten): mittlere Mondperiode
   *  von 29,53 Tagen, gerechnet ab dem Neumond am 6.1.2000, 18:14 UTC (Näherung).
   * =================================================================== */

  /** Phase als Wert 0..1 (0 = Neumond, 0,5 = Vollmond, danach abnehmend). */
  function moonPhase(date) {
    const SYNODIC_DAYS = 29.530588853, REFERENCE_NEW_MOON = Date.UTC(2000, 0, 6, 18, 14);
    const days = (date.getTime() - REFERENCE_NEW_MOON) / 86400000;
    return (((days / SYNODIC_DAYS) % 1) + 1) % 1;
  }

  /**
   * Zeichnet die Mondscheibe: dunkle Kreisfläche plus beleuchteter Teil.
   * Der beleuchtete Teil besteht aus einem Halbkreis und einer Ellipsenhälfte
   * (Terminator). Bei zunehmendem Mond ist rechts beleuchtet, bei abnehmendem links.
   */
  function drawMoon(date) {
    const svg = $('#moon');
    if (!svg) return;
    const p = moonPhase(date), r = 50, k = Math.cos(2 * Math.PI * p);
    const terminatorRx = Math.abs(k) * r, sweep = k > 0 ? 0 : 1;
    const litPath = `M0 ${-r} A${r} ${r} 0 0 1 0 ${r} A${terminatorRx.toFixed(2)} ${r} 0 0 ${sweep} 0 ${-r}Z`;
    const mirror = p > 0.5 ? ' transform="scale(-1 1)"' : '';       // abnehmend: spiegeln
    svg.innerHTML = `<circle r="${r}" class="moon-dark"/><path d="${litPath}" class="moon-lit"${mirror}/>`;
    svg.setAttribute('aria-label', 'Mondphase ' + Math.round(p * 100) + ' %');
  }

  /* ===================================================================
   *  6. WETTERSZENE
   *  Das Bild in der Mitte zeigt das Außenwetter als SVG:
   *
   *   Himmel      Tag oder Nacht (Helligkeit in lux, sonst Sonnenlicht, sonst Uhrzeit)
   *   Bewölkung   am Tag drei Stufen:
   *                 KLAR          Sonnenlicht erreicht >= 70 % dessen, was bei wolkenlosem Himmel möglich wäre
   *                               -> keine Wolken, volle Sonne
   *                 LEICHT BEWÖLKT 35 bis 70 % -> dünne Wolken, die Sonne ist schwach zu sehen
   *                 DICHT         unter 35 % -> dichte Wolken, Sonne verborgen
   *               Außerdem DICHT bei Regen, Luftfeuchte über dem Grenzwert (Standard 90 %) oder UV-Index 0
   *               (die UV-Regel gilt nicht, wenn der Himmel messbar klar ist: im Winter ist der UV-Index
   *               auch bei Sonne oft 0). Nachts gibt es nur klar oder dicht (kein Sonnenlicht messbar).
   *               Das "mögliche Sonnenlicht" wird aus Standort, Datum und Uhrzeit berechnet (Sonnenstand);
   *               ohne Standort gelten feste W/m²-Werte (siehe FALLBACK_*).
   *   Regen       nur, wenn sich der Regenzähler erhöht (der Sensor "Regen an/aus" wird nicht benutzt):
   *               dunkle dichte Wolken und starker Regen
   *   Sonne       nur am Tag, nicht bei dichten Wolken (bei leichter Bewölkung abgeschwächt)
   *   Mond        nur nachts und nur ohne dichte Wolken – in der echten Mondphase (Kalender)
   *   Boden       Schnee bei <= 0 °C, sonst Gras in Farbe der Jahreszeit
   *   Sonnenblume Wachstumsphase nach Datum (Europa): Keimling, Jungpflanze, Knospe, Blüte,
   *               Samenreife, verdorrt
   *
   *  Welche Teile sichtbar sind, steuern die Attribute data-day, data-dense, data-light, data-rain,
   *  data-snow und data-season am <svg> (siehe wetter.css).
   * =================================================================== */
  const scene = $('#scene');

  // Ohne Standort (latitude/longitude = null) gelten feste Grenzwerte für das Sonnenlicht in W/m².
  // Sie sind nur grob: bei tiefem Sonnenstand (Winter) wird "klar" nie erreicht.
  const FALLBACK_DENSE_BELOW_WM2 = 100;
  const FALLBACK_CLEAR_FROM_WM2 = 500;
  // Unter diesem möglichen Sonnenlicht (Sonne sehr tief) ist der Vergleich nicht aussagekräftig
  const MIN_CLEAR_SKY_WM2 = 60;

  /**
   * Möglicher Sonnenschein bei wolkenlosem Himmel (Globalstrahlung in W/m²) für Datum und Uhrzeit.
   * Sonnenstand nach der NOAA-Näherung, Strahlung nach Haurwitz: 1098 * cos(z) * exp(-0.057 / cos(z)),
   * z = Zenitwinkel. Ergebnis Mitteleuropa: Juni mittags ca. 900, Dezember mittags ca. 240 W/m².
   * Gibt null zurück, wenn kein Standort konfiguriert ist oder die Sonne zu tief steht.
   */
  function clearSkySunlight(date) {
    const lat = numOrNull(SCENE_CFG.latitude), lon = numOrNull(SCENE_CFG.longitude);
    if (lat === null || lon === null) return null;
    const rad = Math.PI / 180;
    const utcHour = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
    const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 1);
    const doy = Math.floor((date.getTime() - startOfYear) / 86400000) + 1;
    const g = 2 * Math.PI / 365 * (doy - 1 + (utcHour - 12) / 24);                           // Jahreswinkel
    const eqTime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
                   - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));                // Zeitgleichung (Minuten)
    const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
                 + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);   // Deklination
    const solarMinutes = utcHour * 60 + eqTime + 4 * lon;                                    // wahre Sonnenzeit
    const hourAngle = (solarMinutes / 4 - 180) * rad;
    const cosZ = Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(hourAngle);
    if (cosZ <= 0.02) return null;
    const ghi = 1098 * cosZ * Math.exp(-0.057 / cosZ);
    return ghi >= MIN_CLEAR_SKY_WM2 ? ghi : null;
  }

  /* ---------- Farb- und Rechenhilfen ---------- */
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const lerp = (a, b, t) => a + (b - a) * t;

  /** Mischt zwei Farben "#rrggbb": t = 0 ergibt a, t = 1 ergibt b. */
  function mixColor(a, b, t) {
    const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16), k = clamp01(t);
    const ch = (shift) => Math.round(lerp((pa >> shift) & 255, (pb >> shift) & 255, k));
    return '#' + [16, 8, 0].map((sh) => ch(sh).toString(16).padStart(2, '0')).join('');
  }

  /** Zahl oder null (für optionale Messwerte). */
  const numOrNull = (v) => (v !== null && v !== undefined && v !== '' && isFinite(+v) ? +v : null);

  /* ---------- Jahreszeit und Sonnenblume ---------- */

  // Tage vor Monatsbeginn in einem Jahr ohne 29. Februar
  const DAYS_BEFORE_MONTH = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

  /** Tag im Jahr (1..365; der 29. Februar zählt wie der 28.). */
  function dayOfYear(date) {
    const m = date.getMonth(), d = Math.min(date.getDate(), m === 1 ? 28 : 31);
    return DAYS_BEFORE_MONTH[m] + d;
  }

  /** Meteorologische Jahreszeit (Europa, Nordhalbkugel). */
  function seasonOf(date) {
    const m = date.getMonth() + 1;
    return m >= 3 && m <= 5 ? 'spring' : m >= 6 && m <= 8 ? 'summer' : m >= 9 && m <= 11 ? 'autumn' : 'winter';
  }

  /**
   * Wachstumsphasen der Sonnenblume über das Jahr. Zwischen den Stützpunkten wird weich
   * übergeblendet. Spalten: Tag im Jahr, Wuchshöhe, Blattfülle, Knospe/Blütenkopf, Blüte offen,
   * Verwelken, Kopf hängt (jeweils 0..1).
   *   Winter  verdorrte Pflanze (Reste des Vorjahres)      Frühling  Keimling, dann Jungpflanze
   *   Sommer  Knospe, dann volle Blüte                     Herbst    Samenreife, dann verdorrt
   */
  const PLANT_KEYS = [
    //  Tag   höhe  blätter knospe blüte welk  hängt
    [   1,   0.55,  0.45,   1,     0,    1,    1   ],   // 1. Januar:    trockene Pflanze
    [  59,   0.55,  0.45,   1,     0,    1,    1   ],   // 28. Februar
    [  60,   0.08,  0.10,   0,     0,    0,    0   ],   // 1. März:      Keimling (neue Pflanze)
    [  91,   0.20,  0.30,   0,     0,    0,    0   ],   // 1. April:     Jungpflanze
    [ 121,   0.45,  0.60,   0,     0,    0,    0   ],   // 1. Mai
    [ 152,   0.70,  0.85,   0.5,   0,    0,    0   ],   // 1. Juni:      Knospe bildet sich
    [ 182,   0.95,  1,      1,     0.25, 0,    0   ],   // 1. Juli:      Blüte beginnt
    [ 196,   1,     1,      1,     1,    0,    0   ],   // Mitte Juli:   volle Blüte
    [ 244,   1,     1,      1,     1,    0.1,  0.05],   // 1. September: Blüte klingt ab
    [ 274,   1,     0.9,    1,     0.7,  0.5,  0.5 ],   // 1. Oktober:   Samenreife
    [ 305,   0.95,  0.6,    1,     0.15, 0.85, 0.85],   // 1. November:  verdorrt
    [ 335,   0.8,   0.35,   1,     0,    1,    1   ],   // 1. Dezember:  trocken
    [ 365,   0.6,   0.45,   1,     0,    1,    1   ],   // 31. Dezember
  ];

  /** Zustand der Pflanze für ein Datum: { h, leaves, bud, bloom, wilt, droop }. */
  function plantState(date) {
    const doy = dayOfYear(date);
    let i = 0;
    while (i < PLANT_KEYS.length - 2 && doy > PLANT_KEYS[i + 1][0]) i++;
    const A = PLANT_KEYS[i], B = PLANT_KEYS[i + 1];
    const t = B[0] === A[0] ? 1 : clamp01((doy - A[0]) / (B[0] - A[0]));
    const v = (n) => lerp(A[n], B[n], t);
    return { h: v(1), leaves: v(2), bud: v(3), bloom: v(4), wilt: v(5), droop: v(6) };
  }

  /** Name der Wachstumsphase (für die Bildbeschreibung). */
  function plantStageName(date) {
    const d = dayOfYear(date);
    return d < 60 || d >= 335 ? 'verdorrte Pflanze (Winter)' : d < 91 ? 'Keimling (Frühling)'
      : d < 152 ? 'Jungpflanze (Frühling)' : d < 182 ? 'Knospe (Sommer)' : d < 244 ? 'Blüte (Sommer)'
      : d < 305 ? 'Samenreife (Herbst)' : 'verdorrt (Herbst)';
  }

  /** Punkt auf der Stängelkurve (kubische Bézierkurve von (0,0) nach (tx,-H)), t = 0..1. */
  function stemPoint(t, H, tx) {
    const p = [[0, 0], [0, -H * 0.45], [tx * 0.3, -H * 0.75], [tx, -H]], u = 1 - t;
    const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    return { x: w.reduce((s, k, i) => s + k * p[i][0], 0), y: w.reduce((s, k, i) => s + k * p[i][1], 0) };
  }

  /** SVG der Sonnenblume für eine Wachstumsphase (Ursprung = Fußpunkt am Boden). */
  function plantSvg(p) {
    const H = 118 * p.h, tx = 20 * p.droop;                       // Wuchshöhe, seitliches Neigen der Spitze
    const stem = mixColor('#4c9a46', '#8a6d3b', p.wilt);
    const leafC = mixColor('#5aae52', '#a98a3a', p.wilt);
    const petalC = mixColor('#ffd23f', '#a8741c', p.wilt);
    const discC = mixColor(mixColor('#6aa84f', '#6b3f12', clamp01(p.bloom * 1.6)), '#2e1c0c', p.wilt);
    const bractC = mixColor('#4c9a46', '#6b5a2a', p.wilt);
    let out = `<path d="M0 0 C0 ${(-H * 0.45).toFixed(1)} ${(tx * 0.3).toFixed(1)} ${(-H * 0.75).toFixed(1)} ${tx.toFixed(1)} ${(-H).toFixed(1)}" fill="none" stroke="${stem}" stroke-width="${(2.5 + 3.5 * p.h).toFixed(1)}" stroke-linecap="round"/>`;

    // Blätter: paarweise abwechselnd links/rechts, oben kleiner; verwelkt hängen sie herab
    const n = Math.max(2, Math.round(2 + p.leaves * 6));
    for (let i = 0; i < n; i++) {
      const t = 0.16 + 0.68 * (n === 1 ? 0 : i / (n - 1)), side = i % 2 ? 1 : -1;
      const s = (0.12 + 0.88 * p.leaves) * (0.55 + 0.45 * p.h) * (1 - 0.4 * (i / n));
      const pt = stemPoint(t, H, tx);
      const rot = side * (-10 + 40 * p.wilt);                       // verwelkt: Blatt klappt nach unten
      out += `<path transform="translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)}) rotate(${rot.toFixed(0)}) scale(${(s * side).toFixed(2)} ${s.toFixed(2)})" ` +
             `d="M0 0 C26 -4 38 -22 34 -36 C12 -32 2 -18 0 0Z" fill="${leafC}"/>`;
    }
    // Keimling: zwei runde Keimblätter an der Spitze
    if (p.h < 0.2) {
      [-1, 1].forEach((sd) => {
        out += `<ellipse cx="${sd * 6}" cy="${(-H - 1).toFixed(1)}" rx="6" ry="3" transform="rotate(${sd * 20} ${sd * 6} ${(-H - 1).toFixed(1)})" fill="${leafC}"/>`;
      });
    }

    // Blütenkopf: Knospe (grün) -> Blüte (gelbe Blütenblätter, brauner Kern) -> Samenkopf (dunkel, hängend)
    if (p.bud > 0.02) {
      const r0 = 6 + 14 * p.bud + 8 * p.bloom;                       // Radius des Kerns
      const hy = -H + 10 * p.droop, rot = p.droop * 100;
      let head = '';
      if (p.bloom < 0.35) {                                          // grüne Hüllblätter (Knospe)
        for (let i = 0; i < 10; i++) {
          head += `<ellipse cx="0" cy="${(-(r0 + 2)).toFixed(1)}" rx="3.4" ry="${(6 + 5 * p.bud).toFixed(1)}" transform="rotate(${i * 36})" fill="${bractC}" opacity="${(1 - p.bloom * 1.6).toFixed(2)}"/>`;
        }
      }
      if (p.bloom > 0.05) {                                          // gelbe Blütenblätter
        const L = 6 + 20 * p.bloom;
        for (let i = 0; i < 16; i++) {
          if (((i * 7) % 16) / 16 < p.wilt * 0.85) continue;        // verwelkt: Blütenblätter fallen aus
          head += `<ellipse cx="0" cy="${(-(r0 + L * 0.5 - 2)).toFixed(1)}" rx="${(3.8 + 2 * p.bloom).toFixed(1)}" ry="${(L * 0.5).toFixed(1)}" transform="rotate(${(i * 22.5).toFixed(1)})" fill="${petalC}" opacity="${(1 - 0.35 * p.wilt).toFixed(2)}"/>`;
        }
      }
      head += `<circle r="${r0.toFixed(1)}" fill="${discC}" stroke="${mixColor(discC, '#000000', 0.35)}" stroke-width="1"/>`;
      if (p.bloom > 0.4 || p.wilt > 0.5) {                           // Kerne als Punktmuster (Spirale)
        const seedC = mixColor(discC, '#b88a55', 0.45), cnt = 34;
        for (let i = 1; i <= cnt; i++) {
          const rr = r0 * 0.92 * Math.sqrt(i / cnt), an = i * 2.39996;
          head += `<circle cx="${(rr * Math.cos(an)).toFixed(1)}" cy="${(rr * Math.sin(an)).toFixed(1)}" r="1.15" fill="${seedC}"/>`;
        }
      }
      out += `<g transform="translate(${tx.toFixed(1)} ${hy.toFixed(1)}) rotate(${rot.toFixed(0)})">${head}</g>`;
    }
    return out;
  }

  /** Zeichnet die Sonnenblume für das Datum neu (einmal pro Tag nötig). */
  function drawPlant(date) {
    const g = $('#scene-plant');
    if (g) g.innerHTML = plantSvg(plantState(date));
  }

  /* ---------- Mond in der Szene: echte Mondphase ---------- */

  /**
   * Zeichnet den Mond der Szene: die dunkle Seite schwach sichtbar, der beleuchtete Teil hell
   * (Halbkreis + Ellipsenhälfte, wie bei der Kachel "Mondphase"; zunehmend rechts, abnehmend links).
   * Die Stärke des Leuchtens richtet sich nach dem beleuchteten Anteil.
   */
  function drawSceneMoon(date) {
    const g = $('#scene-moon');
    if (!g) return;
    const p = moonPhase(date), r = 50, k = Math.cos(2 * Math.PI * p);
    const illum = (1 - k) / 2;                                       // 0 = Neumond, 1 = Vollmond
    const rx = Math.abs(k) * r, sweep = k > 0 ? 0 : 1;
    const lit = `M0 ${-r} A${r} ${r} 0 0 1 0 ${r} A${rx.toFixed(2)} ${r} 0 0 ${sweep} 0 ${-r}Z`;
    const mirror = p > 0.5 ? ' transform="scale(-1 1)"' : '';
    g.innerHTML = `
      <circle r="82" fill="url(#glow)" opacity="${(0.1 + 0.55 * illum).toFixed(2)}"/>
      <circle r="${r}" class="moon-shade"/>
      <clipPath id="scene-moon-lit"><path d="${lit}"${mirror}/></clipPath>
      <g clip-path="url(#scene-moon-lit)">
        <circle r="${r}" class="moonball"/>
        <ellipse cx="-14" cy="-12" rx="14" ry="10" class="maria"/><ellipse cx="14" cy="8" rx="11" ry="9" class="maria"/>
        <circle cx="-22" cy="16" r="5" class="crater"/><circle cx="24" cy="-18" r="4" class="crater"/>
        <circle cx="4" cy="30" r="4.5" class="crater"/><circle cx="-4" cy="-32" r="3.5" class="crater"/>
      </g>`;
    g.setAttribute('aria-label', 'Mond, ' + Math.round(illum * 100) + ' % beleuchtet');
  }

  /* ---------- Aufbau ---------- */

  /** Einfacher, wiederholbarer Zufall (immer dieselben Positionen). */
  function seededRandom(seed) {
    let s = seed;
    return () => (s = (s * 16807) % 2147483647) / 2147483647;
  }

  /** Baut die Szene einmalig auf; Mond und Sonnenblume werden danach nach Datum gezeichnet. */
  function buildScene() {
    if (!scene) return;

    let stars = '';                                       // feste Sternpositionen
    [[40, 40], [120, 24], [190, 66], [250, 30], [330, 52], [400, 22], [520, 40], [60, 110], [150, 96], [360, 100]]
      .forEach(([x, y], i) => { stars += `<circle cx="${x}" cy="${y}" r="${i % 3 ? 1.5 : 2.2}"/>`; });

    let rays = '';                                        // 12 Sonnenstrahlen
    for (let i = 0; i < 12; i++) {
      rays += `<line x1="0" y1="-50" x2="0" y2="-66" transform="rotate(${i * 30})"/>`;
    }

    // Dichte Wolkendecke: sich überlappende Wolken in zwei Reihen (x, y, Maßstab). Die Wolken reichen höchstens
    // bis zum oberen Drittel des Bildes (Bildhöhe 270 -> Unterkante <= 90). Wolkenform: Oberkante y+10*Maßstab,
    // Unterkante y+80*Maßstab.
    let deck = '';
    [[-50, -36, 1.5], [40, -32, 1.5], [130, -38, 1.5], [220, -34, 1.5], [310, -37, 1.5], [400, -33, 1.5], [490, -36, 1.5],
     [-10, -12, 1.2], [85, -9, 1.2], [180, -13, 1.2], [275, -10, 1.2], [370, -12, 1.2], [465, -9, 1.2]]
      .forEach(([x, y, k]) => { deck += `<use href="#cl" transform="translate(${x} ${y}) scale(${k})"/>`; });

    // Animierter Regen: drei Schichten (fern, mittel, nah) mit unterschiedlicher Tropfenstärke und Geschwindigkeit.
    // Jede Schicht ist ein Muster aus Tropfen, das doppelt (um RAIN_TILE versetzt) gezeichnet wird; wetter.css
    // schiebt die Schicht endlos entlang der Tropfenneigung um genau eine Musterhöhe nach unten, so wiederholt
    // sich die Bewegung nahtlos. Sichtbar ist nur der Bereich unter den Wolken (clipPath).
    const RAIN_TILE = 160, RAIN_TOP = 78, RAIN_SLANT = 0.3;
    let rain = '';
    [{ cls: 'far', n: 46, len: [9, 15] }, { cls: 'mid', n: 46, len: [14, 22] }, { cls: 'near', n: 30, len: [20, 30] }]
      .forEach((layer, li) => {
        const rnd = seededRandom(7 + li * 13);
        let tile = '';
        for (let i = 0; i < layer.n; i++) {
          const x = rnd() * 720 - 80, y = RAIN_TOP + rnd() * RAIN_TILE, len = layer.len[0] + rnd() * (layer.len[1] - layer.len[0]);
          tile += `<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(x - len * RAIN_SLANT).toFixed(1)}" y2="${(y + len).toFixed(1)}"/>`;
        }
        rain += `<g class="drops ${layer.cls}"><g>${tile}</g>` +
                `<g transform="translate(${(RAIN_TILE * RAIN_SLANT).toFixed(0)} ${-RAIN_TILE})">${tile}</g></g>`;
      });

    scene.innerHTML = `
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style="stop-color:var(--sky-t)"/><stop offset="1" style="stop-color:var(--sky-b)"/>
        </linearGradient>
        <radialGradient id="glow"><stop offset="0.55" stop-color="#fff" stop-opacity=".45"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
        <path id="cl" d="M0 80a26 26 0 0 1 12-48 36 36 0 0 1 68 3 24 24 0 0 1 4 45z"/>
        <clipPath id="rain-clip"><rect x="0" y="78" width="570" height="160"/></clipPath>
      </defs>
      <rect width="570" height="270" fill="url(#sky)"/>
      <!-- Nacht ohne dichte Wolken: Sterne und Mond (echte Mondphase, siehe drawSceneMoon) -->
      <g class="stars" data-g="stars">${stars}</g>
      <g data-g="moon" id="scene-moon" transform="translate(470 74)"></g>
      <!-- Tag ohne dichte Wolken: Sonne -->
      <g data-g="sun" transform="translate(470 74)">
        <circle r="38" class="sunball"/><g class="rays">${rays}</g>
      </g>
      <!-- Leicht bewölkt (Tag, Sonnenlicht > 50 W/m²): dünne weiße Wolken, eine davon vor der Sonne -->
      <g class="light" data-g="light">
        <use href="#cl" transform="translate(28 16) scale(0.85)"/>
        <use href="#cl" transform="translate(168 -6) scale(0.7)"/>
        <use href="#cl" transform="translate(296 20) scale(0.8)"/>
        <use href="#cl" transform="translate(398 18) scale(0.8)"/>
      </g>
      <!-- Dichte Wolkendecke (bei Regen, Luftfeuchte > 85 %, UV-Index 0 am Tag) -->
      <rect class="overcast" width="570" height="270"/>
      <g class="dense" data-g="dense"><rect x="0" y="0" width="570" height="76"/>${deck}</g>
      <!-- Boden und Sonnenblume (Wachstumsphase nach Datum) -->
      <path class="ground" d="M0 236 Q90 224 180 232 T360 230 T570 226 V270 H0Z"/>
      <g transform="translate(272 232)" class="plant" id="scene-plant"></g>
      <!-- Starker Regen -->
      <g class="rain" data-g="rain" clip-path="url(#rain-clip)">${rain}</g>`;

    const now = new Date();
    drawSceneMoon(now);
    drawPlant(now);
  }

  /**
   * Passt die Szene an die Messwerte an:
   *   Tag/Nacht : Helligkeit (lux) >= 30; sonst Sonnenlicht >= 1 W/m²; sonst Uhrzeit 7–18 Uhr
   *   Regen     : Regenzähler hat sich erhöht (V.rain_rising, vom Server berechnet)
   *   Licht     : am Tag Verhältnis "gemessen / möglich bei klarem Himmel" (clearSkySunlight),
   *               ersatzweise feste W/m²-Grenzen
   *   Dicht     : Regen, Luftfeuchte > Grenzwert, Licht unter dem Dichte-Anteil oder UV-Index 0 (außer bei klarem Himmel)
   *   Leicht    : kein dichter Himmel, Tag und Licht zwischen Dichte- und Klar-Anteil -> Sonne schwach sichtbar
   *   Klar      : sonst
   *   Schnee    : Außentemperatur <= 0 °C (sonst Gras)
   */
  function updateScene(V, now) {
    if (!scene) return;
    let isDay;
    if (numOrNull(V.lux) !== null) isDay = +V.lux >= 30;
    else if (numOrNull(V.sunlight) !== null) isDay = +V.sunlight >= 1;
    else isDay = now.getHours() >= 7 && now.getHours() < 18;

    const uv = numOrNull(V.uv), humidity = numOrNull(V.humidity), temp = numOrNull(V.temp), sunlight = numOrNull(V.sunlight);
    const raining = V.rain_rising === true;                          // nur der Regenzähler zählt (vom Server ausgewertet)
    const humid = humidity !== null && humidity > SCENE_CFG.humidityLimit;

    // Lichtverhältnisse am Tag: 'clear' | 'light' | 'dense' | null (unbekannt)
    let lightLevel = null;
    if (isDay && sunlight !== null) {
      const possible = clearSkySunlight(now);
      if (possible !== null) {
        const share = sunlight / possible;                           // Anteil des möglichen Sonnenlichts
        lightLevel = share >= SCENE_CFG.clearIndex ? 'clear' : share >= SCENE_CFG.denseIndex ? 'light' : 'dense';
      } else if (numOrNull(SCENE_CFG.latitude) === null) {          // kein Standort: feste Grenzwerte
        lightLevel = sunlight >= FALLBACK_CLEAR_FROM_WM2 ? 'clear' : sunlight >= FALLBACK_DENSE_BELOW_WM2 ? 'light' : 'dense';
      }                                                              // Standort bekannt, Sonne aber sehr tief: unbekannt
    }

    // UV-Index 0 am Tag: die Sonne ist verdeckt - es sei denn, das Sonnenlicht zeigt einen klaren Himmel
    const noSun = isDay && uv !== null && uv <= 0 && lightLevel !== 'clear';
    const dense = raining || humid || noSun || lightLevel === 'dense';
    const light = !dense && lightLevel === 'light';

    scene.dataset.day = isDay ? '1' : '0';
    scene.dataset.dense = dense ? '1' : '0';
    scene.dataset.light = light ? '1' : '0';
    scene.dataset.rain = raining ? '1' : '0';
    scene.dataset.snow = (temp !== null && temp <= 0) ? '1' : '0';
    scene.dataset.season = seasonOf(now);

    const sky = raining ? 'Regen, dichte Wolken' : dense ? 'dichte Wolken' : light ? 'leicht bewölkt' : 'klar';
    scene.setAttribute('aria-label',
      `${isDay ? 'Tag' : 'Nacht'}, ${sky}. Sonnenblume: ${plantStageName(now)}`);
  }

  /* ===================================================================
   *  7. MESSWERTE DARSTELLEN
   *  Jedes Element mit data-num="<Name>" bekommt den Wert values[<Name>].
   * =================================================================== */

  /**
   * Zeichnet alle Zahlen, den Kompasspfeil und die Szene neu.
   * In der Innenansicht ersetzen die Werte des Innensensors die von Temperatur, Luftfeuchte
   * und Batterie; Taupunkt, Wind, Szene usw. bleiben Außenwerte.
   */
  function renderValues() {
    const V = Object.assign({}, state.last ? state.last.values : {});    // Außenwerte

    // Regen: Rate bevorzugt, sonst Gesamtmenge (Anzeige immer in mm)
    const rate = V.rain_rate, total = V.rain_total;
    const useTotal = (rate === null || rate === undefined) && total !== null && total !== undefined;
    // Tagesmenge seit 0 Uhr (rain_today, vom Server aus Zähler + Zustandsdatei berechnet). Gibt es einen
    // Zähler, aber noch keine Zustandsdatei, bleibt die Anzeige leer (der Zähler selbst wäre keine Tagesmenge).
    V.rain = numOrNull(V.rain_today) !== null ? V.rain_today : (useTotal ? null : (rate === undefined ? null : rate));

    // Sonnenlicht: je nach gewählter Einheit W/m² oder lux (Name "sun" in der Kachel)
    V.sun = state.sunUnit === 'lux' ? V.lux : V.sunlight;

    // Werte, die tatsächlich angezeigt werden (Innenansicht: Innensensor oder leer)
    const shown = Object.assign({}, V);
    const inside = state.view === 'in';
    if (inside) {
      const ind = state.indoor && state.indoor.ok ? state.indoor : {};
      shown.temp      = ind.temp      ?? null;
      shown.humidity  = ind.humidity  ?? null;
      shown.battery   = ind.battery   ?? null;
      shown.battery_v = ind.battery_v ?? null;
    }

    $$('[data-num]').forEach((el) => {
      const isWind = el.dataset.wind === '1';
      let decimals = +el.dataset.dec || 0;
      if (inside && el.dataset.decIn) decimals = +el.dataset.decIn;
      let value = shown[el.dataset.num];

      // Windwerte kommen in m/s; bei km/h umrechnen (ab 100 ohne Nachkommastelle, sonst zu breit)
      if (isWind && state.windUnit === 'kmh' && value !== null && value !== undefined && isFinite(+value)) {
        value = +value * 3.6;
        if (value >= 100) decimals = 0;
      }

      // Sonnenlicht: lux ohne Nachkommastellen, W/m² mit zwei
      let placeholder = el.dataset.ph || '--';
      if (el.dataset.num === 'sun') {
        decimals = state.sunUnit === 'lux' ? 0 : 2;
        placeholder = state.sunUnit === 'lux' ? '-----' : '-.--';
      }

      let text = formatNumber(value, decimals);
      if (text === null) text = placeholder;                 // Platzhalter, z. B. "--.-"
      if (el.dataset.suffix) text += el.dataset.suffix;       // z. B. "°" bei der Windrichtung

      const unit = isWind ? (state.windUnit === 'kmh' ? 'km/h' : 'm/s') : el.dataset.unit;
      setSeg(el, text, el.dataset.small === '1', unit, isWind);
    });

    // Regen-Kachel: Fehlt die Menge, steht der Grund im Tooltip (und in der Statusleiste)
    const rainTile = $('.p-rain');
    const rainNote = state.last && state.last.meta ? state.last.meta.rain_note : null;
    if (rainTile) rainTile.title = rainNote ? 'Regen: ' + rainNote : '';

    setCompassArrow(formatNumber(V.wind_dir, 0));
    updateScene(V, new Date());                              // Szene zeigt immer das Außenwetter
  }

  /* ===================================================================
   *  8. STATUSANZEIGEN
   * =================================================================== */

  /** Alter der Sensordaten in Sekunden (Alter laut Server + seit dem Abruf vergangene Zeit). */
  function sensorAge() {
    const last = state.last;
    if (!last || last.meta.age === null || last.meta.age === undefined) return null;
    return last.meta.age + (Date.now() - state.fetchedAt) / 1000;
  }

  /**
   * Bestimmt den Verbindungszustand und die zugehörigen Texte:
   *   ok       alles aktuell
   *   partial  nur ein Teil der Komponenten konnte geladen werden
   *   stale    Sensor meldet sich seit längerer Zeit nicht
   *   err      Abruf fehlgeschlagen (letzte Werte bleiben sichtbar)
   *   wait     noch keine Antwort
   */
  function getConnection() {
    const last = state.last, age = sensorAge();
    const stale = CFG.staleAfter > 0 && age !== null && age > CFG.staleAfter;
    const partial = !!(last && last.meta.warning);
    const key = state.error ? 'err' : !last ? 'wait' : stale ? 'stale' : partial ? 'partial' : 'ok';

    const dev = last ? deviceOf(last) : {};
    const view = {
      ok:      ['VERBUNDEN',   'c-teal',  last ? `${last.meta.loaded} Komponenten geladen` : ''],
      partial: ['TEILWEISE',   'c-warn',  last ? last.meta.warning : ''],
      stale:   ['VERALTET',    'c-warn',  age !== null ? `Sensor meldet sich seit ${fmtAge(age)} nicht` : ''],
      err:     ['KEINE DATEN', 'c-bad',   state.error + (last ? ' (letzte Werte werden weiter angezeigt)' : '')],
      wait:    ['VERBINDE …',  'c-white', 'Daten werden geladen'],
    }[key];
    return { key, age, dev, title: view[0], cls: view[1], message: view[2] };
  }

  /**
   * Verbindungszustand des Innensensors (Datei auf dem Server):
   *   err    Server nicht erreichbar bzw. Datei fehlt/unbrauchbar
   *   stale  Sensor hat sich länger nicht gemeldet (Schwelle liefert der Server, wegen Tiefschlaf)
   *   ok     Daten aktuell
   */
  function getIndoorConnection() {
    const ind = state.indoor;
    const make = (key, title, cls, message, age) => ({ key, age: age ?? null, dev: {}, title, cls, message });
    if (!state.reachable) {
      return state.error ? make('err', 'KEINE DATEN', 'c-bad', state.error)
                         : make('wait', 'VERBINDE …', 'c-white', 'Daten werden geladen');
    }
    if (!ind) return make('err', 'KEINE DATEN', 'c-bad', 'Innensensor nicht eingerichtet (indoor_file)');
    if (!ind.ok) return make('err', 'KEINE DATEN', 'c-bad', ind.error || 'Innensensor-Datei nicht lesbar');

    const age = (ind.age ?? 0) + (Date.now() - state.indoorAt) / 1000;
    if (ind.stale_after > 0 && age > ind.stale_after) {
      return make('stale', 'VERALTET', 'c-warn', `Innensensor meldet sich seit ${fmtAge(age)} nicht`, age);
    }
    const signal = ind.rssi != null ? `Signal ${ind.rssi} dBm, ` : '';
    return make('ok', 'VERBUNDEN', 'c-teal', `${signal}Meldung vor ${fmtAge(age)}`, age);
  }

  /** Kachel "Verbindung". */
  function renderConnectionPanel(c) {
    const el = $('#conn-state');
    el.textContent = c.title;
    el.className = 'state ' + c.cls;
    const msg = $('#conn-msg');
    msg.textContent = c.message;
    msg.title = c.message;                                // volle Meldung als Tooltip (Text wird gekürzt)
  }

  /** Kachel "Letzte Aktualisierung": last_updated_ts des Geräts als Uhrzeit, Datum und Alter. */
  function renderUpdatePanel(age) {
    const last = state.last;
    const ts = last ? (last.meta.device_ts || last.meta.latest_ts) : null;
    if (!ts) {
      setSeg($('#upd-time'), '--:--:--');
      $('#upd-note').textContent = '';
      return;
    }
    const d = new Date(ts * 1000);
    setSeg($('#upd-time'), `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`);
    $('#upd-note').textContent = `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}` +
      (age !== null ? `, vor ${fmtAge(age)}` : '');
  }

  /** Statusleiste unter dem Dashboard: Zustand, Abrufalter, Batterie, Signal. */
  function renderStatusBar(c) {
    const last = state.last, parts = [];
    if (last) {
      parts.push(`Abruf vor ${fmtAge((Date.now() - state.fetchedAt) / 1000)}`);
      const battery = (last.devices || []).map((x) => x.battery).filter((x) => x != null);
      if (battery.length) parts.push(`Batterie ${Math.min(...battery)} %`);
      if (c.dev.rssi != null) parts.push(`Signal ${c.dev.rssi} dBm`);
      if (last.meta.rain_note) parts.push(`Regen: ${last.meta.rain_note}`);   // Grund, warum keine Regenmenge angezeigt wird
    }
    const word = c.title.toLowerCase().replace(/^./, (ch) => ch.toUpperCase());
    // Mit DOM-Knoten und textContent aufbauen (kein innerHTML): so kann kein Text als HTML gedeutet werden
    const bar = $('#status');
    bar.replaceChildren();
    const add = (text, bold) => {
      const span = document.createElement('span');
      if (bold) { const b = document.createElement('b'); b.textContent = text; span.appendChild(b); }
      else span.textContent = text;
      bar.appendChild(span);
    };
    add(word, true);
    parts.forEach((p) => add(p, false));
  }

  /** Aktualisiert alle Statusanzeigen (wird jede Sekunde und nach jedem Abruf aufgerufen).
   *  Kachel "Verbindung" folgt der gewählten Ansicht, Punkt und Statusleiste zeigen den Außensensor. */
  function renderStatus() {
    const outdoor = getConnection();                                          // Außensensor (Quelle)
    const shown = state.view === 'in' ? getIndoorConnection() : outdoor;      // Zustand der aktuellen Ansicht
    $('#dot').className = 'dot ' + (outdoor.key === 'partial' ? 'stale' : outdoor.key);
    stage.classList.toggle('stale', shown.key === 'err' || shown.key === 'stale');   // Zahlen abdunkeln
    renderConnectionPanel(shown);
    renderUpdatePanel(outdoor.age);
    renderStatusBar(outdoor);
  }

  /* ===================================================================
   *  9. EINHEITEN-UMSCHALTER
   *  Wind:         Ein Klick auf "Böen" oder "Windgeschwindigkeit" schaltet beide gemeinsam
   *                zwischen m/s und km/h um.
   *  Sonnenlicht:  Ein Klick auf die Kachel schaltet zwischen W/m² und lux um.
   *  Die Wahl bleibt jeweils im Browser gespeichert.
   * =================================================================== */
  function applyWindUnit() {
    const label = state.windUnit === 'kmh' ? 'km/h' : 'm/s';
    $$('.wind-toggle').forEach((el) =>
      el.setAttribute('aria-label', `Windgeschwindigkeit in ${label}, Klicken zum Umschalten`));
  }

  function toggleWindUnit() {
    state.windUnit = state.windUnit === 'ms' ? 'kmh' : 'ms';
    store.set('dash-wind-unit', state.windUnit);
    applyWindUnit();
    renderValues();
  }

  function initWindToggle() {
    const saved = store.get('dash-wind-unit');
    if (saved === 'kmh' || saved === 'ms') state.windUnit = saved;
    $$('.wind-toggle').forEach((el) => {
      el.addEventListener('click', toggleWindUnit);
      el.addEventListener('keydown', (ev) => {               // auch per Tastatur bedienbar
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleWindUnit(); }
      });
    });
    applyWindUnit();
  }

  /** Sonnenlicht: Einheit anzeigen (Text und Bedienhilfe) und beim Klick wechseln. */
  function applySunUnit() {
    const label = state.sunUnit === 'lux' ? 'lux' : 'W/m²';
    $$('[data-sun-unit]').forEach((el) => { el.textContent = label; });
    $$('.sun-toggle').forEach((el) =>
      el.setAttribute('aria-label', `Sonnenlicht in ${label}, Klicken zum Umschalten`));
  }

  function toggleSunUnit() {
    state.sunUnit = state.sunUnit === 'wm2' ? 'lux' : 'wm2';
    store.set('dash-sun-unit', state.sunUnit);
    applySunUnit();
    renderValues();
  }

  function initSunToggle() {
    const saved = store.get('dash-sun-unit');
    if (saved === 'lux' || saved === 'wm2') state.sunUnit = saved;
    $$('.sun-toggle').forEach((el) => {
      el.addEventListener('click', toggleSunUnit);
      el.addEventListener('keydown', (ev) => {               // auch per Tastatur bedienbar
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleSunUnit(); }
      });
    });
    applySunUnit();
  }

  /* ===================================================================
   * 10. ANSICHT AUSSEN / INNEN
   *  Ein Klick auf die Kachel "Verbindung" wechselt zwischen Außen- und Innenwerten:
   *  Temperatur, Luftfeuchte und Batterie zeigen dann den Innensensor, und in den
   *  Überschriften (Elemente mit data-scope) steht "INNEN" statt "AUSSEN".
   *  Die Wahl bleibt im Browser gespeichert.
   * =================================================================== */
  function applyView() {
    const scope = state.view === 'in' ? 'INNEN' : 'AUSSEN';
    const other = state.view === 'in' ? 'außen' : 'innen';
    $$('[data-scope]').forEach((el) => { el.textContent = scope; });
    const tile = $('#view-toggle');
    if (tile) tile.setAttribute('aria-label',
      `Anzeige: ${scope.toLowerCase()}. Klicken, um auf ${other} zu wechseln`);
  }

  function toggleView() {
    state.view = state.view === 'in' ? 'out' : 'in';
    store.set('dash-view', state.view);
    applyView();
    renderValues();
    renderStatus();
  }

  function initViewToggle() {
    const saved = store.get('dash-view');
    if (saved === 'in' || saved === 'out') state.view = saved;
    const tile = $('#view-toggle');
    if (tile) {
      tile.addEventListener('click', toggleView);
      tile.addEventListener('keydown', (ev) => {             // auch per Tastatur bedienbar
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggleView(); }
      });
    }
    applyView();
  }

  /* ===================================================================
   * 11. UHR UND DATUM (lokale Browserzeit, jede Sekunde)
   * =================================================================== */
  const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

  function tick() {
    const now = new Date();
    setSeg($('#date'), `${pad2(now.getDate())}·${pad2(now.getMonth() + 1)}·${now.getFullYear()}`);
    $('#wday').textContent = WEEKDAYS[now.getDay()];
    setSeg($('#time'), `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`);

    // Mondphase nur einmal pro Stunde neu zeichnen
    const moonKey = now.toDateString() + now.getHours();
    if (moonKey !== state.moonKey) { state.moonKey = moonKey; drawMoon(now); drawSceneMoon(now); }

    // Sonnenblume (Wachstumsphase) nur einmal pro Tag neu zeichnen
    const plantKey = now.toDateString();
    if (plantKey !== state.plantKey) { state.plantKey = plantKey; drawPlant(now); }

    renderStatus();                                       // Alter-Angaben laufen sekündlich mit
  }

  /** Startet die Uhr und ruft tick() jeweils zum nächsten Sekundenwechsel auf. */
  function startClock() {
    tick();
    setTimeout(startClock, 1000 - (Date.now() % 1000) + 5);
  }

  /* ===================================================================
   * 12. DATENABRUF PER XHR
   *  Ein Abruf nach dem anderen: Der nächste Timer startet erst, wenn der aktuelle
   *  Abruf beendet ist (kein Überholen bei langsamer Quelle).
   * =================================================================== */
  function poll() {
    clearTimeout(state.pollTimer);
    const xhr = new XMLHttpRequest();
    // Zeitstempel verhindert, dass ein Zwischenspeicher alte Antworten liefert
    xhr.open('GET', CFG.api + (CFG.api.indexOf('?') >= 0 ? '&' : '?') + '_=' + Date.now());
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.timeout = Math.max(3000, CFG.refresh * 1000 - 500);

    // Abschluss (Erfolg oder Fehler): Zustand setzen, neu zeichnen, nächsten Abruf planen
    const finish = (errorMessage) => {
      state.error = errorMessage || null;
      renderValues();
      renderStatus();
      state.pollTimer = setTimeout(poll, CFG.refresh * 1000);
    };

    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* keine gültige JSON-Antwort */ }
      state.reachable = !!data && typeof data === 'object';
      // Innensensor kommt auch dann mit, wenn der Außensensor-Abruf auf dem Server gescheitert ist
      if (state.reachable && 'indoor' in data) {
        state.indoor = (data.indoor && typeof data.indoor === 'object') ? data.indoor : null;
        state.indoorAt = Date.now();
      }
      if (isPayload(data)) {
        state.last = data;
        state.fetchedAt = Date.now();
        finish(null);
      } else {
        finish(data && typeof data.error === 'string' ? data.error : 'Antwort nicht lesbar (HTTP ' + xhr.status + ')');
      }
    };
    xhr.onerror = () => { state.reachable = false; finish('Server nicht erreichbar'); };
    xhr.ontimeout = () => { state.reachable = false; finish('Zeitüberschreitung'); };
    xhr.send();
  }

  // Beim Zurückkehren in den Tab sofort aktualisieren
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  /* ===================================================================
   * 13. DESIGN HELL / DUNKEL
   *  Die Wahl wird am <html>-Element als data-theme gesetzt und gespeichert.
   * =================================================================== */
  function initThemeToggle() {
    const root = document.documentElement;
    const current = () => root.dataset.theme ||
      (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

    const saved = store.get('dash-theme');
    if (saved === 'dark' || saved === 'light') root.dataset.theme = saved;

    $('#theme').addEventListener('click', () => {
      const next = current() === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      store.set('dash-theme', next);
    });
  }

  /* ===================================================================
   * 14. START
   * =================================================================== */
  buildCompassTicks();
  buildScene();
  initWindToggle();
  initSunToggle();
  initViewToggle();
  initThemeToggle();
  startClock();     // Uhr, Datum, Mondphase, Statusanzeigen
  poll();           // erster Datenabruf; danach alle CFG.refresh Sekunden
})();
