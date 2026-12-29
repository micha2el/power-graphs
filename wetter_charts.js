/**
 * WETTERSTATION – DIAGRAMME  (wetter_charts.js)
 *
 * Gehört zur Seite wetter.php?ansicht=charts. Aufgaben:
 *   - Diagrammdaten per XHR von wetter.php?api=charts&range=day|week|month holen
 *     (der Server liest sie aus der PostgreSQL-Datenbank)
 *   - Liniendiagramme mit Chart.js zeichnen (lib/chart.umd.js, lokal eingebunden:
 *     es wird nichts von fremden Servern geladen und nichts an Dritte gesendet)
 *   - Umschalter Täglich / Wöchentlich / Monatlich, Design hell/dunkel
 *
 * Aufbau
 *    1. Einstellungen und Hilfsfunktionen
 *    2. Zustand
 *    3. Definition der Diagramme
 *    4. Oberfläche aufbauen (Abschnitte, Kacheln)
 *    5. Datenreihen und Diagramm-Einstellungen (Linien; Regen als Balken je Tag)
 *    6. Zeichnen
 *    7. Datenabruf per XHR
 *    8. Bedienung (Zeitraum, Design)
 *    9. Start
 *
 * Datenformat der Antwort (spaltenweise):
 *   { ok, range, from, to, generated,
 *     outdoor: { t: [Zeitpunkte], cols: { temp: [Werte], … } }  oder { error: "Text" },
 *     indoor:  { … } }
 *   "day":   t = lokale Zeit "YYYY-MM-DDTHH:MM:SS"     (Messreihe der letzten Stunden)
 *   "week":  t = lokale Zeit "YYYY-MM-DDTHH:MM:SS"     (Messreihe der letzten Tage)
 *   "month": t = Datum "YYYY-MM-DD", ein Platz je Tag   (Tageswerte, fehlende Tage = null)
 */
(() => {
  'use strict';

  /* ===================================================================
   *  1. EINSTELLUNGEN UND HILFSFUNKTIONEN
   * =================================================================== */

  // Einstellungen kommen aus wetter.php als JSON-Block (<script type="application/json" id="dash-config">)
  function readConfig() {
    try { return JSON.parse(document.getElementById('dash-config').textContent) || {}; }
    catch (e) { return {}; }
  }
  const CFG = Object.assign({ api: '?api=charts', refresh: 60, dailyHours: 24, weeklyDays: 7, monthlyDays: 28 }, readConfig());
  CFG.refresh = Math.max(10, Number(CFG.refresh) || 60);

  const $ = (sel, root = document) => root.querySelector(sel);
  const pad2 = (n) => String(n).padStart(2, '0');
  const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

  /** Lesen/Schreiben im Browserspeicher, ohne bei gesperrtem Speicher abzustürzen. */
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* Speicher nicht verfügbar */ } },
  };

  /** Wert einer CSS-Variablen (z. B. "--ch-temp") – so folgen die Diagramme dem Design hell/dunkel. */
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  /** "#rrggbb" + Deckkraft -> "rgba(r,g,b,a)" (für die Flächen zwischen Min und Max). */
  function withAlpha(color, alpha) {
    const m = /^#([0-9a-f]{6})$/i.exec(color);
    if (!m) return color;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  /** "2026-12-22T14:05:00" -> Date (lokale Zeit, so wie in der Datenbank gespeichert). */
  function parseWall(str) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(str);
    return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : new Date(NaN);
  }

  /** "2026-12-22" -> Date (Mittag, damit Zeitzonen den Tag nicht verschieben). */
  function parseDay(str) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
    return m ? new Date(+m[1], m[2] - 1, +m[3], 12) : new Date(NaN);
  }

  /** Zahl mit deutscher Schreibweise und fester Nachkommastellenzahl: 1234.5 -> "1.234,5" (grouping=false: "1234,5"). */
  const fmtNumber = (v, dec, grouping = true) =>
    Number(v).toLocaleString('de-DE', { minimumFractionDigits: dec, maximumFractionDigits: dec, useGrouping: grouping });

  /* ===================================================================
   *  2. ZUSTAND
   * =================================================================== */
  const state = {
    range: 'day',       // 'day' = Täglich, 'week' = Wöchentlich, 'month' = Monatlich
    data: null,         // letzte Antwort des Servers
    charts: [],         // erzeugte Chart.js-Diagramme (zum Aufräumen)
    cards: {},          // id -> { canvas, empty } (Elemente der Kacheln)
    xhr: null,          // laufender Abruf
    timer: null,        // Timer für den nächsten Abruf
  };

  /* ===================================================================
   *  3. DEFINITION DER DIAGRAMME
   *  Jedes Diagramm gehört zu einer Datenquelle ("outdoor" / "indoor") und beschreibt,
   *  welche Spalten gezeigt werden:
   *    raw:   bei "Täglich" und "Wöchentlich" (Messreihe): Liste von Linien { key, label }
   *    daily: bei "Monatlich" (Tageswerte): { avg, min, max } -> Durchschnitt als Linie, Min/Max
   *           gestrichelt mit Fläche dazwischen, oder { lines: [...] } -> mehrere einzelne Linien
   *    zero: Achse beginnt bei 0     max: feste Obergrenze der Achse
   *    group: false = ohne Tausenderpunkt (z. B. Luftdruck 1013 statt 1.013)
   *    bars:  true = Balkendiagramm mit einem Balken je Tag (Tagesmenge) bei Wöchentlich/Monatlich;
   *           bei Täglich bleibt es eine Linie (Verlauf der Menge seit 0 Uhr)
   * =================================================================== */
  const SECTIONS = [
    {
      title: 'Außen', src: 'outdoor',
      charts: [
        { id: 'o-temp', title: 'Temperatur', unit: '°C', dec: 1, color: 'temp',
          raw: [{ key: 'temp', label: 'Temperatur' }],
          daily: { avg: 'temp_avg', min: 'temp_min', max: 'temp_max' } },
        { id: 'o-hum', title: 'Luftfeuchte', unit: '%', dec: 0, color: 'hum', max: 100,
          raw: [{ key: 'humidity', label: 'Luftfeuchte' }],
          daily: { avg: 'hum_avg', min: 'hum_min', max: 'hum_max' } },
        { id: 'o-uv', title: 'UV-Index', unit: '', dec: 1, color: 'uv', zero: true,
          raw: [{ key: 'uvindex', label: 'UV-Index' }],
          daily: { avg: 'uv_avg', min: 'uv_min', max: 'uv_max' } },
        { id: 'o-wind', title: 'Windgeschwindigkeit', unit: 'm/s', dec: 1, color: 'wind', zero: true,
          raw: [{ key: 'wind', label: 'Wind' }, { key: 'windmax', label: 'Böen' }],
          daily: { lines: [{ key: 'wind_avg', label: 'Wind Ø' }, { key: 'wind', label: 'Wind max' }, { key: 'windmax', label: 'Böen max' }] } },
        { id: 'o-sun', title: 'Sonnenlicht', unit: 'lux', dec: 0, color: 'sun', zero: true,
          raw: [{ key: 'luminance', label: 'Sonnenlicht' }],
          daily: { avg: 'sun_avg', max: 'sun_max' } },
        { id: 'o-press', title: 'Luftdruck', unit: 'hPa', dec: 1, color: 'press', group: false,
          raw: [{ key: 'pressure', label: 'Luftdruck' }],
          daily: { avg: 'pressure_avg', min: 'pressure_min', max: 'pressure_max' } },
        { id: 'o-rain', title: 'Regen (Tagesmenge)', unit: 'mm', dec: 1, color: 'rain', zero: true, bars: true,
          raw: [{ key: 'rain', label: 'Regen' }],
          daily: { lines: [{ key: 'rain_max', label: 'Regen (Tagesmenge)' }] } },
      ],
    },
    {
      title: 'Innen', src: 'indoor',
      charts: [
        { id: 'i-temp', title: 'Temperatur', unit: '°C', dec: 1, color: 'temp',
          raw: [{ key: 'temp', label: 'Temperatur' }],
          daily: { avg: 'temp_avg', min: 'temp_min', max: 'temp_max' } },
        { id: 'i-hum', title: 'Luftfeuchte', unit: '%', dec: 1, color: 'hum', max: 100,
          raw: [{ key: 'hum', label: 'Luftfeuchte' }],
          daily: { avg: 'hum_avg', min: 'hum_min', max: 'hum_max' } },
        { id: 'i-batt', title: 'Batterie', unit: '%', dec: 0, color: 'batt', zero: true, max: 100,
          raw: [{ key: 'battery', label: 'Batterie' }],
          daily: { lines: [{ key: 'battery', label: 'Batterie Ø' }] } },
      ],
    },
  ];

  /* ===================================================================
   *  4. OBERFLÄCHE AUFBAUEN
   *  Mit DOM-Knoten und textContent (kein innerHTML).
   * =================================================================== */
  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  /** Erzeugt für jedes Diagramm eine Kachel mit Überschrift, Zeichenfläche und Hinweisfeld. */
  function buildLayout() {
    const root = $('#charts-root');
    SECTIONS.forEach((sec) => {
      const section = el('section', 'ch-section');
      section.appendChild(el('h2', '', sec.title));
      const grid = el('div', 'ch-grid');
      sec.charts.forEach((def) => {
        const card = el('article', 'ch-card');
        const h3 = el('h3', '', def.title);
        if (def.unit) h3.appendChild(el('span', 'ch-unit', def.unit));
        card.appendChild(h3);
        const box = el('div', 'ch-box');
        const canvas = document.createElement('canvas');
        canvas.setAttribute('role', 'img');
        canvas.setAttribute('aria-label', `${def.title} ${sec.title.toLowerCase()}`);
        const empty = el('div', 'ch-empty', 'Lade Daten …');
        box.appendChild(canvas);
        box.appendChild(empty);
        card.appendChild(box);
        grid.appendChild(card);
        state.cards[def.id] = { canvas, empty };
      });
      section.appendChild(grid);
      root.appendChild(section);
    });
  }

  /* ===================================================================
   *  5. DATENREIHEN UND DIAGRAMM-EINSTELLUNGEN
   * =================================================================== */

  /**
   * Bei "Täglich": Zeitreihe als Punkte {x: Zeit in ms, y: Wert}. Ist zwischen zwei Messungen eine
   * große Lücke (Sensor ausgefallen), wird die Linie unterbrochen statt quer durchgezogen.
   */
  function dayPoints(times, values) {
    const xs = times.map((t) => parseWall(t).getTime());
    const diffs = [];
    for (let i = 1; i < xs.length; i++) diffs.push(xs[i] - xs[i - 1]);
    diffs.sort((a, b) => a - b);
    const median = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 0;
    const maxGap = Math.max(median * 3, 20 * 60 * 1000);

    const pts = [];
    for (let i = 0; i < xs.length; i++) {
      if (i > 0 && xs[i] - xs[i - 1] > maxGap) pts.push({ x: (xs[i] + xs[i - 1]) / 2, y: null });
      pts.push({ x: xs[i], y: values[i] ?? null });
    }
    return pts;
  }

  /** Hat die Datenreihe mindestens einen echten Wert? */
  const hasValues = (arr) => Array.isArray(arr) && arr.some((v) => v !== null && v !== undefined);

  /**
   * Stellt die Linien eines Diagramms zusammen.
   * Rückgabe: Liste von { label, key, kind } mit kind = 'main' | 'side' | 'min' | 'max'
   *   main = Hauptlinie (durchgezogen), side = weitere Linie (gestrichelt),
   *   max/min = Grenzen mit Fläche dazwischen.
   */
  function lineSpecs(def, range) {
    if (range !== 'month') {                       // Messreihe (Täglich, Wöchentlich)
      return def.raw.map((l, i) => ({ label: l.label, key: l.key, kind: i === 0 ? 'main' : 'side' }));
    }
    const w = def.daily;                           // Tageswerte (Monatlich)
    if (w.lines) return w.lines.map((l, i) => ({ label: l.label, key: l.key, kind: i === 0 ? 'main' : 'side' }));
    const out = [];
    if (w.max) out.push({ label: 'Max', key: w.max, kind: 'max' });
    if (w.min) out.push({ label: 'Min', key: w.min, kind: 'min' });
    out.push({ label: 'Ø', key: w.avg, kind: 'main' });
    return out;
  }

  /** Chart.js-Datensätze für ein Diagramm. */
  function buildDatasets(def, src, range) {
    const color = cssVar('--ch-' + def.color) || '#4dabf7';
    const specs = lineSpecs(def, range);
    const hasBand = specs.some((s) => s.kind === 'min') && specs.some((s) => s.kind === 'max');
    const isDaily = range === 'month';              // Tageswerte: ein Punkt je Tag
    const dense = src.t.length > 14;                // viele Tage: kleinere Punkte

    return specs.map((spec) => {
      const values = src.cols[spec.key] || [];
      const data = isDaily ? values.map((v) => v ?? null) : dayPoints(src.t, values);
      const ds = {
        label: spec.label, data, borderColor: color, backgroundColor: color,
        borderWidth: spec.kind === 'main' ? 2.4 : 1.4,
        pointRadius: isDaily ? (dense ? (spec.kind === 'main' ? 2.5 : 1.5) : (spec.kind === 'main' ? 3.5 : 2)) : 0,
        pointHoverRadius: 5, tension: isDaily ? 0.15 : 0.25, spanGaps: false, fill: false,
      };
      if (spec.kind !== 'main') ds.borderDash = [6, 4];
      if (spec.kind === 'max' && hasBand) {                           // Fläche zwischen Max (dieses) und Min (nächstes)
        ds.fill = '+1';
        ds.backgroundColor = withAlpha(color, 0.16);
      }
      if (spec.kind === 'side') ds.borderColor = withAlpha(color, 0.65);
      return ds;
    });
  }

  /**
   * Ticks der Zeitachse bei Messreihen:
   *   bis ca. 1,5 Tage ("Täglich"): volle Stunden im Abstand von 3/4/6 Stunden
   *   länger ("Wöchentlich"):       lokale Mitternacht, je nach Breite jeden oder jeden n-ten Tag
   */
  function rawTicks(scale) {
    const w = scale.chart.width, span = scale.max - scale.min;
    const ticks = [];
    if (span <= 36 * 3600 * 1000) {
      const stepH = w < 420 ? 6 : w < 720 ? 4 : 3;
      const d = new Date(scale.min);
      d.setMinutes(0, 0, 0);
      d.setHours(Math.floor(d.getHours() / stepH) * stepH);
      for (let t = d.getTime(); t <= scale.max; ) {
        if (t >= scale.min) ticks.push({ value: t });
        const next = new Date(t);
        next.setHours(next.getHours() + stepH);
        t = next.getTime();
      }
    } else {
      const maxTicks = w < 420 ? 4 : w < 720 ? 6 : 8;
      const stepDays = Math.max(1, Math.ceil((span / 86400000) / maxTicks));
      const d = new Date(scale.min);
      d.setHours(0, 0, 0, 0);
      if (d.getTime() < scale.min) d.setDate(d.getDate() + 1);
      for (let t = d.getTime(); t <= scale.max; ) {
        ticks.push({ value: t });
        const next = new Date(t);
        next.setDate(next.getDate() + stepDays);
        t = next.getTime();
      }
    }
    scale.ticks = ticks;
  }

  /** Beschriftung der Zeitachse: Uhrzeit "14:00", um Mitternacht Wochentag und Datum (zweizeilig). */
  function rawTickLabel(value) {
    const d = new Date(value);
    return (d.getHours() === 0 && d.getMinutes() === 0)
      ? [WEEKDAYS[d.getDay()], `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.`]
      : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  /** Komplette Chart.js-Konfiguration für ein Diagramm. */
  function buildConfig(def, src, range, data) {
    const text = cssVar('--ch-text') || '#888';
    const grid = cssVar('--ch-grid') || 'rgba(128,128,128,.2)';
    const datasets = buildDatasets(def, src, range);
    const isDaily = range === 'month';

    // X-Achse: Messreihen (Täglich, Wöchentlich) = Zeit (linear in ms, feste Grenzen), Monatlich = ein Platz je Tag
    const xScale = isDaily
      ? { type: 'category', labels: src.t.map((t) => {
            const d = parseDay(t);
            return [WEEKDAYS[d.getDay()], `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.`];   // zweizeilig
          }),
          grid: { color: grid }, ticks: { color: text, maxRotation: 0, autoSkip: true, maxTicksLimit: 14 } }
      : { type: 'linear', min: parseWall(data.from).getTime(), max: parseWall(data.to).getTime(),
          afterBuildTicks: rawTicks,
          grid: { color: grid }, ticks: { color: text, maxRotation: 0, autoSkip: false, callback: rawTickLabel } };

    // Y-Achse
    const yScale = { grid: { color: grid }, ticks: { color: text, callback: (v) => fmtNumber(v, def.dec > 0 && Number.isInteger(v) ? 0 : def.dec, def.group !== false) } };
    if (def.zero) yScale.beginAtZero = true;
    if (def.max !== undefined) yScale.suggestedMax = def.max;

    return {
      type: 'line',
      data: { labels: isDaily ? xScale.labels : undefined, datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: { x: xScale, y: yScale },
        plugins: {
          legend: { display: datasets.length > 1, labels: { color: text, boxWidth: 18, boxHeight: 2, font: { size: 11 } } },
          tooltip: {
            callbacks: {
              title: (items) => {
                if (!items.length) return '';
                if (isDaily) {
                  const d = parseDay(src.t[items[0].dataIndex]);
                  return `${WEEKDAYS[d.getDay()]}, ${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
                }
                const d = new Date(items[0].parsed.x);
                return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
              },
              label: (item) => {
                const v = item.parsed.y;
                return v === null || v === undefined ? `${item.dataset.label}: –`
                  : `${item.dataset.label}: ${fmtNumber(v, def.dec, def.group !== false)}${def.unit ? ' ' + def.unit : ''}`;
              },
            },
          },
        },
      },
    };
  }

  /* ---------- Balkendiagramm (Regen: Tagesmenge) ---------- */

  /** Alle Tage (YYYY-MM-DD) von "from" bis "to" einschließlich, jeweils lokaler Kalendertag. */
  function dayRange(from, to) {
    const out = [];
    const d = parseDay(from.slice(0, 10)), end = parseDay(to.slice(0, 10));
    for (let i = 0; i < 400 && d <= end; i++) {
      out.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`);
      d.setDate(d.getDate() + 1);
    }
    return out;
  }

  /**
   * Tagesmengen für das Balkendiagramm.
   *   Monatlich:               fertige Tageswerte (rain_max = Tagesmaximum der Menge seit 0 Uhr)
   *   Täglich / Wöchentlich:   aus der Messreihe: je Kalendertag der höchste Wert
   *                            (die Menge "seit 0 Uhr" steigt über den Tag, ihr Maximum ist die Tagesmenge)
   */
  function dailyAmounts(def, src, range, data) {
    if (range === 'month') {
      const spec = lineSpecs(def, range)[0];
      return { days: src.t, values: (src.cols[spec.key] || []).map((v) => v ?? null) };
    }
    const key = lineSpecs(def, range)[0].key, values = src.cols[key] || [], maxima = {};
    src.t.forEach((t, i) => {
      const v = values[i];
      if (v === null || v === undefined) return;
      const day = t.slice(0, 10);
      if (maxima[day] === undefined || v > maxima[day]) maxima[day] = v;
    });
    const days = dayRange(data.from, data.to);
    return { days, values: days.map((d) => (maxima[d] === undefined ? null : maxima[d])) };
  }

  /** Chart.js-Konfiguration für ein Balkendiagramm mit einem Balken je Tag. */
  function buildBarConfig(def, src, range, data) {
    const color = cssVar('--ch-' + def.color) || '#4dabf7';
    const text = cssVar('--ch-text') || '#888';
    const grid = cssVar('--ch-grid') || 'rgba(128,128,128,.2)';
    const { days, values } = dailyAmounts(def, src, range, data);
    const labels = days.map((t) => {
      const d = parseDay(t);
      return [WEEKDAYS[d.getDay()], `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.`];      // zweizeilig
    });
    return {
      type: 'bar',
      data: { labels, datasets: [{
        label: 'Regen', data: values, backgroundColor: withAlpha(color, 0.6), borderColor: color,
        borderWidth: 1.5, borderRadius: 3, maxBarThickness: 44,
      }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { type: 'category', grid: { display: false }, ticks: { color: text, maxRotation: 0, autoSkip: true, maxTicksLimit: 14 } },
          y: { beginAtZero: true, grid: { color: grid },
               ticks: { color: text, callback: (v) => fmtNumber(v, Number.isInteger(v) ? 0 : def.dec) } },
        },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: {
            title: (items) => {
              if (!items.length) return '';
              const d = parseDay(days[items[0].dataIndex]);
              return `${WEEKDAYS[d.getDay()]}, ${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
            },
            label: (item) => (item.parsed.y === null || item.parsed.y === undefined
              ? 'Tagesmenge: –' : `Tagesmenge: ${fmtNumber(item.parsed.y, def.dec)} ${def.unit}`),
          } },
        },
      },
    };
  }

  /* ===================================================================
   *  6. ZEICHNEN
   * =================================================================== */

  /** Entfernt alle Diagramme (vor dem Neuzeichnen, bei Wechsel von Zeitraum oder Design). */
  function destroyCharts() {
    state.charts.forEach((c) => c.destroy());
    state.charts = [];
  }

  /** Zeigt in einer Kachel nur einen Hinweistext statt des Diagramms. */
  function showMessage(id, message) {
    const card = state.cards[id];
    card.canvas.hidden = true;
    card.empty.textContent = message;
    card.empty.hidden = false;
  }

  /** Zeichnet alle Diagramme neu aus state.data. */
  function renderAll() {
    destroyCharts();
    const data = state.data;
    const message = !data ? 'Lade Daten …' : (!data.ok ? (data.error || 'Keine Daten') : null);

    SECTIONS.forEach((sec) => {
      const src = data && data.ok ? data[sec.src] : null;
      sec.charts.forEach((def) => {
        const card = state.cards[def.id];
        // Kein Ergebnis, Fehler oder keine einzige Zahl -> Hinweis statt Diagramm
        if (message) return showMessage(def.id, message);
        if (!src) return showMessage(def.id, 'Keine Daten');
        if (src.error) return showMessage(def.id, src.error);
        const specs = lineSpecs(def, state.range);
        if (!specs.some((s) => hasValues(src.cols[s.key]))) {
          return showMessage(def.id, state.range === 'month' ? 'Keine Tageswerte im Zeitraum' : 'Keine Messwerte im Zeitraum');
        }
        card.canvas.hidden = false;
        card.empty.hidden = true;
        // Balken je Tag nur bei Wöchentlich/Monatlich; bei Täglich der Verlauf der Regenmenge über den Tag (Linie)
        const config = (def.bars && state.range !== 'day') ? buildBarConfig(def, src, state.range, data) : buildConfig(def, src, state.range, data);
        state.charts.push(new Chart(card.canvas, config));
      });
    });
    renderInfo();
  }

  /** Kopfzeile: Zeitraum, Anzahl Messpunkte, Stand – oder die Fehlermeldung. */
  function renderInfo() {
    const info = $('#charts-info');
    const data = state.data;
    info.className = 'charts-info';
    if (!data) { info.textContent = 'Lade Daten …'; return; }
    if (!data.ok) {
      info.classList.add('bad');
      info.textContent = data.error || 'Daten konnten nicht geladen werden';
      return;
    }
    const gen = parseWall(data.generated);
    const stand = `Stand ${pad2(gen.getHours())}:${pad2(gen.getMinutes())}:${pad2(gen.getSeconds())}`;
    const count = (s) => (s && s.t ? s.t.length : 0);
    if (state.range === 'month') {
      const d = (data.outdoor && data.outdoor.cols) ? data.outdoor.cols.temp_avg.filter((v) => v !== null).length : 0;
      info.textContent = `Letzte ${CFG.monthlyDays} Tage (Tageswerte) · ${d} Tage mit Werten außen · ${stand}`;
    } else {
      const span = state.range === 'day' ? `Letzte ${CFG.dailyHours} Stunden` : `Letzte ${CFG.weeklyDays} Tage`;
      info.textContent = `${span} · ${count(data.outdoor)} Messpunkte außen, ${count(data.indoor)} innen · ${stand}`;
    }
    if (data.outdoor && data.outdoor.error) { info.classList.add('warn'); }
    if (data.indoor && data.indoor.error)   { info.classList.add('warn'); }
  }

  /* ===================================================================
   *  7. DATENABRUF PER XHR
   *  Ein Abruf nach dem anderen; der nächste Timer startet erst nach dem Ende des aktuellen.
   * =================================================================== */
  function load() {
    clearTimeout(state.timer);
    if (state.xhr) { state.xhr.abort(); state.xhr = null; }

    const range = state.range;                      // Zeitraum, für den dieser Abruf gilt
    const xhr = new XMLHttpRequest();
    state.xhr = xhr;
    xhr.open('GET', CFG.api + (CFG.api.indexOf('?') >= 0 ? '&' : '?') + 'range=' + range + '&_=' + Date.now());
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.timeout = 20000;

    const finish = (data) => {
      if (state.xhr !== xhr) return;                // inzwischen wurde ein neuer Abruf gestartet
      state.xhr = null;
      if (range === state.range) { state.data = data; renderAll(); }
      state.timer = setTimeout(load, CFG.refresh * 1000);
    };

    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* keine gültige JSON-Antwort */ }
      if (!data || typeof data !== 'object') data = { ok: false, error: 'Antwort nicht lesbar (HTTP ' + xhr.status + ')' };
      if (data.ok !== true) data = { ok: false, error: typeof data.error === 'string' ? data.error : 'Daten konnten nicht geladen werden' };
      finish(data);
    };
    xhr.onerror = () => finish({ ok: false, error: 'Server nicht erreichbar' });
    xhr.ontimeout = () => finish({ ok: false, error: 'Zeitüberschreitung' });
    xhr.send();
  }

  /* ===================================================================
   *  8. BEDIENUNG
   * =================================================================== */

  /** Zeitraum Täglich / Wöchentlich wählen. */
  function setRange(range, fromUser) {
    if (range !== 'day' && range !== 'week' && range !== 'month') return;
    state.range = range;
    $('#charts-root').dataset.range = range;        // CSS: bei "month" breitere Diagramme (2 je Zeile)
    document.querySelectorAll('.seg-switch button').forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.range === range ? 'true' : 'false'));
    if (fromUser) store.set('dash-chart-range', range);
    state.data = null;                              // alte Daten gehören zum anderen Zeitraum
    renderAll();
    load();
  }

  /** Design hell/dunkel (gleiche Einstellung wie im Dashboard). Diagramme werden neu gezeichnet. */
  function initTheme() {
    const root = document.documentElement;
    const current = () => root.dataset.theme ||
      (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const saved = store.get('dash-theme');
    if (saved === 'dark' || saved === 'light') root.dataset.theme = saved;

    $('#theme').addEventListener('click', () => {
      const next = current() === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      store.set('dash-theme', next);
      renderAll();                                   // Farben neu einlesen
    });
    if (window.matchMedia) {
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!root.dataset.theme) renderAll(); });
    }
  }

  /* ===================================================================
   *  9. START
   * =================================================================== */
  function start() {
    if (typeof Chart === 'undefined') {
      $('#charts-info').textContent = 'Diagramm-Bibliothek konnte nicht geladen werden (lib/chart.umd.js).';
      $('#charts-info').classList.add('bad');
      return;
    }
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    Chart.defaults.font.size = 12;

    buildLayout();
    initTheme();
    document.querySelectorAll('.seg-switch button').forEach((b) =>
      b.addEventListener('click', () => setRange(b.dataset.range, true)));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });

    const saved = store.get('dash-chart-range');
    setRange(saved === 'week' || saved === 'month' ? saved : 'day', false);
  }

  start();
})();
