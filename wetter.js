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
 * wind_dir, wind_avg, wind_gust, rain_rate, rain_total, rain_active, pressure, uv, lux,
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
   *  Statisch gezeichnet; welche Teile sichtbar sind, steuern die Attribute
   *  data-day, data-rain, data-cloud und data-snow (siehe wetter.css).
   * =================================================================== */
  const scene = $('#scene');

  /** Baut die Szene einmalig auf: Himmel, Sterne, Mond, Sonne, Wolken, Regen, Boden, Sonnenblume. */
  function buildScene() {
    if (!scene) return;

    let petals = '';                                      // 14 Blütenblätter im Kreis
    for (let i = 0; i < 14; i++) {
      petals += `<ellipse cx="0" cy="-27" rx="7" ry="15" transform="rotate(${i * 360 / 14})" class="petal"/>`;
    }
    let stars = '';                                       // feste Sternpositionen
    [[40, 40], [120, 24], [190, 66], [250, 30], [330, 52], [400, 22], [520, 40], [60, 110], [150, 96], [360, 100]]
      .forEach(([x, y], i) => { stars += `<circle cx="${x}" cy="${y}" r="${i % 3 ? 1.5 : 2.2}"/>`; });
    let drops = '';                                       // Regenstriche, gleichmäßig verteilt
    for (let i = 0; i < 26; i++) {
      const x = 14 + (i * 23) % 540, y = 70 + (i * 37) % 120;
      drops += `<line x1="${x}" y1="${y}" x2="${x - 6}" y2="${y + 18}"/>`;
    }
    let rays = '';                                        // 12 Sonnenstrahlen
    for (let i = 0; i < 12; i++) {
      rays += `<line x1="0" y1="-50" x2="0" y2="-66" transform="rotate(${i * 30})"/>`;
    }

    scene.innerHTML = `
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style="stop-color:var(--sky-t)"/><stop offset="1" style="stop-color:var(--sky-b)"/>
        </linearGradient>
        <radialGradient id="glow"><stop offset="0.55" stop-color="#fff" stop-opacity=".45"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
      </defs>
      <rect width="570" height="270" fill="url(#sky)"/>
      <!-- Nacht: Sterne und Mond -->
      <g class="stars" data-g="night">${stars}</g>
      <g data-g="night" transform="translate(470 74)">
        <circle r="78" fill="url(#glow)"/><circle r="50" class="moonball"/>
        <circle cx="-14" cy="-10" r="9" class="crater"/><circle cx="16" cy="14" r="6" class="crater"/><circle cx="10" cy="-24" r="4" class="crater"/>
      </g>
      <!-- Tag: Sonne -->
      <g data-g="day" transform="translate(470 74)">
        <circle r="38" class="sunball"/><g class="rays">${rays}</g>
      </g>
      <!-- Wolken (angedeutet, bei Regen/hoher Feuchte deutlich) und Regen -->
      <g class="clouds" data-g="clouds">
        <path d="M60 120a26 26 0 0 1 12-48 36 36 0 0 1 68 3 24 24 0 0 1 4 45z"/>
        <path d="M190 90a22 22 0 0 1 10-41 30 30 0 0 1 57 3 20 20 0 0 1 3 38z"/>
        <path d="M330 138a24 24 0 0 1 11-45 33 33 0 0 1 62 3 22 22 0 0 1 3 42z"/>
      </g>
      <g class="rain" data-g="rain">${drops}</g>
      <!-- Boden und Sonnenblume -->
      <path class="ground" d="M0 236 Q90 224 180 232 T360 230 T570 226 V270 H0Z"/>
      <g transform="translate(272 232)" class="plant">
        <path d="M0 0 C-2 -30 4 -60 0 -88" class="stem"/>
        <path d="M0 -26 C-26 -30 -34 -50 -32 -62 C-10 -58 -2 -44 0 -26Z" class="leaf"/>
        <path d="M1 -40 C24 -42 34 -58 32 -70 C12 -68 3 -56 1 -40Z" class="leaf"/>
        <g transform="translate(0 -104)">${petals}<circle r="18" class="seed"/></g>
      </g>`;
  }

  /**
   * Passt die Szene an die Messwerte an:
   *   Tag/Nacht : Helligkeit (lux) >= 30; sonst Sonnenlicht >= 1 W/m²; sonst Uhrzeit 7–18 Uhr
   *   Regen     : Regen-Sensor "an" oder Regenrate > 0
   *   Wolken    : bei Regen oder Luftfeuchte >= 85 % deutlich sichtbar
   *   Schnee    : Außentemperatur <= 0 °C (sonst grüner Boden)
   */
  function updateScene(V, now) {
    if (!scene) return;
    let isDay;
    if (V.lux !== null && V.lux !== undefined && isFinite(+V.lux)) isDay = +V.lux >= 30;
    else if (V.sunlight !== null && V.sunlight !== undefined) isDay = +V.sunlight >= 1;
    else isDay = now.getHours() >= 7 && now.getHours() < 18;

    const raining = V.rain_active === true || V.rain_active === 1 || (+V.rain_rate > 0);
    const cloudy = raining || (V.humidity !== null && +V.humidity >= 85);

    scene.dataset.day = isDay ? '1' : '0';
    scene.dataset.snow = (V.temp !== null && isFinite(+V.temp) && +V.temp <= 0) ? '1' : '0';
    scene.dataset.rain = raining ? '1' : '0';
    scene.dataset.cloud = cloudy ? '1' : '0';
    scene.setAttribute('aria-label',
      (isDay ? 'Tag' : 'Nacht') + (raining ? ', Regen' : cloudy ? ', bewölkt' : ', klar'));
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
    V.rain = useTotal ? total : (rate === undefined ? null : rate);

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
    if (moonKey !== state.moonKey) { state.moonKey = moonKey; drawMoon(now); }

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
