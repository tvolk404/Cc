"use strict";

// ---------- Storage (IndexedDB, with an in-memory fallback) ----------
const Store = (() => {
  let dbPromise = null;
  let memory = null; // used when IndexedDB is unavailable

  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!("indexedDB" in window)) return reject(new Error("IndexedDB unavailable"));
        const req = indexedDB.open("sound-level-meter", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("recordings", { keyPath: "id" });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }

  function runMemory(fn) {
    const out = fn(null);
    return out && typeof out === "object" && "result" in out ? out.result : out;
  }

  async function run(mode, fn) {
    if (memory) return runMemory(fn);
    let db;
    try {
      db = await open();
    } catch (err) {
      memory = new Map();
      Recordings.warnStorage();
      return runMemory(fn);
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction("recordings", mode);
      const req = fn(tx.objectStore("recordings"));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  }

  return {
    all: () => run("readonly", (s) => (s ? s.getAll() : { result: [...memory.values()] })).then((r) => r || []),
    put: (rec) => run("readwrite", (s) => (s ? s.put(rec) : void memory.set(rec.id, structuredClone(rec)))),
    remove: (id) => run("readwrite", (s) => (s ? s.delete(id) : void memory.delete(id))),
    clear: () => run("readwrite", (s) => (s ? s.clear() : void memory.clear())),
  };
})();

// ---------- Recordings list, map and export ----------
const Recordings = (() => {
  const $ = (id) => document.getElementById(id);
  const ui = {
    list: $("recList"), empty: $("recEmpty"), count: $("recCount"),
    mapBox: $("mapBox"), map: $("map"), mapMsg: $("mapMsg"), warn: $("storeWarn"),
    summaryCsv: $("exportSummary"), readingsCsv: $("exportReadings"), json: $("exportJson"), deleteAll: $("deleteAll"),
  };

  let items = [];
  const openIds = new Set();
  let map = null, markerLayer = null, trackLayer = null, leafletPromise = null;
  const markers = new Map();

  // ----- helpers -----
  const num = (v, d = 1) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : "--");
  const unitFor = (rec) => (rec.weighting === "Z" ? "dB(Z)" : "dB(A)");
  const hasLoc = (rec) => rec.location && Number.isFinite(rec.location.lat);
  const coordText = (loc) => `${loc.lat.toFixed(5)}, ${loc.lon.toFixed(5)}`;
  const osmUrl = (loc) => `https://www.openstreetmap.org/?mlat=${loc.lat.toFixed(6)}&mlon=${loc.lon.toFixed(6)}#map=17/${loc.lat.toFixed(6)}/${loc.lon.toFixed(6)}`;
  const dateText = (iso) => {
    const d = new Date(iso);
    return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  };
  function durText(s) {
    s = Math.round(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h ? `${h} h ${m} min` : m ? `${m} min ${r} s` : `${r} s`;
  }
  function metaText(rec) {
    return [durText(rec.durationSec), hasLoc(rec) ? coordText(rec.location) : "No location",
      rec.status === "interrupted" ? "Interrupted" : null, rec.note || null].filter(Boolean).join(" · ");
  }
  function make(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }
  function levelColorVar(db) {
    return typeof db === "number" ? zoneFor(db).color : "var(--muted)";
  }
  function levelColorValue(db) {
    const v = levelColorVar(db).match(/var\((--[\w-]+)\)/);
    return v ? cssVar(v[1]) : "#888";
  }

  // ----- lifecycle -----
  async function init() {
    try {
      items = await Store.all();
    } catch (_) {
      items = [];
      warnStorage();
    }
    // Recordings left "in progress" were interrupted (tab closed, crash, battery).
    for (const rec of items) {
      if (rec.status === "recording") {
        rec.status = "interrupted";
        rec.durationSec = rec.samples.length;
        rec.end = new Date(new Date(rec.start).getTime() + rec.samples.length * 1000).toISOString();
        if (rec.leq == null && rec.samples.length) {
          const e = rec.samples.reduce((a, s) => a + Math.pow(10, s.db / 10), 0) / rec.samples.length;
          rec.leq = 10 * Math.log10(e);
          rec.min = Math.min(...rec.samples.map((s) => s.db));
          rec.max = Math.max(...rec.samples.map((s) => s.db));
        }
        Store.put(rec).catch(() => {});
      }
    }
    items = items.filter((r) => r.samples && r.samples.length);
    sortItems();
    render();
  }

  function sortItems() {
    items.sort((a, b) => (a.start < b.start ? 1 : -1));
  }

  // Saves without touching the list (used every few seconds while recording).
  function checkpoint(rec) {
    return Store.put(rec).catch(() => {});
  }

  async function finish(rec) {
    const i = items.findIndex((r) => r.id === rec.id);
    if (i >= 0) items[i] = rec; else items.push(rec);
    sortItems();
    await Store.put(rec).catch(() => warnStorage());
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    render();
  }

  function warnStorage() {
    ui.warn.textContent = "This browser isn't letting the app save data (a private window can do this). Recordings will be lost when you close the page, so export them first.";
    ui.warn.hidden = false;
  }

  // ----- list -----
  function render() {
    ui.count.textContent = items.length ? `(${items.length})` : "";
    ui.empty.hidden = items.length > 0;
    for (const b of [ui.summaryCsv, ui.readingsCsv, ui.json, ui.deleteAll]) b.disabled = items.length === 0;
    resetDeleteAll();

    ui.list.textContent = "";
    for (const rec of items) ui.list.appendChild(renderItem(rec));
    renderMap();
  }

  function renderItem(rec) {
    const det = make("details", "rec");
    det.dataset.id = rec.id;
    det.open = openIds.has(rec.id);

    const sum = make("summary", "rec-sum");
    const left = make("div", "rec-main");
    left.appendChild(make("span", "rec-date", dateText(rec.start)));
    const meta = make("span", "rec-meta");
    meta.textContent = metaText(rec);
    left.appendChild(meta);
    sum.appendChild(left);

    const badge = make("span", "rec-badge");
    badge.style.setProperty("--level", levelColorVar(rec.leq));
    badge.appendChild(make("b", null, num(rec.leq)));
    badge.appendChild(make("small", null, unitFor(rec)));
    sum.appendChild(badge);
    det.appendChild(sum);

    det.addEventListener("toggle", () => {
      if (det.open) {
        openIds.add(rec.id);
        if (!det.querySelector(".rec-body")) det.appendChild(renderBody(rec));
      } else {
        openIds.delete(rec.id);
      }
    });
    if (det.open) det.appendChild(renderBody(rec));
    return det;
  }

  function renderBody(rec) {
    const body = make("div", "rec-body");

    if (rec.status === "interrupted") {
      body.appendChild(make("p", "rec-flag", "Interrupted: the page closed before Stop was pressed. Data up to that moment was kept."));
    }

    const grid = make("dl", "rec-grid");
    const add = (k, v) => {
      const d = make("div");
      d.appendChild(make("dt", null, k));
      d.appendChild(make("dd", null, v));
      grid.appendChild(d);
    };
    const u = unitFor(rec);
    add("Leq (average)", `${num(rec.leq)} ${u}`);
    add("Min", `${num(rec.min)} ${u}`);
    add("Max", `${num(rec.max)} ${u}`);
    add("Peak", `${num(rec.peak)} ${u}`);
    add("Started", new Date(rec.start).toLocaleString());
    add("Duration", durText(rec.durationSec));
    add("Settings", `${rec.weighting === "Z" ? "Z (flat)" : "A-weighted"}, ${rec.response === "slow" ? "Slow" : "Fast"}`);
    add("Calibration offset", `+${num(rec.offset)} dB`);
    body.appendChild(grid);

    const canvas = make("canvas", "rec-chart");
    canvas.height = 120;
    canvas.dataset.id = rec.id;
    body.appendChild(canvas);
    requestAnimationFrame(() => drawMiniChart(canvas, rec));

    const loc = make("div", "rec-loc");
    if (hasLoc(rec)) {
      loc.appendChild(make("span", null, `Location: ${coordText(rec.location)}`));
      if (Number.isFinite(rec.location.accuracy)) loc.appendChild(make("span", "fine", ` ±${Math.round(rec.location.accuracy)} m`));
      const a = make("a", null, "Open in OpenStreetMap");
      a.href = osmUrl(rec.location);
      a.target = "_blank";
      a.rel = "noopener";
      loc.appendChild(a);
    } else {
      loc.appendChild(make("span", "fine", "No location was saved for this recording."));
    }
    body.appendChild(loc);

    const noteLabel = make("label", "rec-note");
    noteLabel.appendChild(make("span", null, "Note"));
    const note = make("input");
    note.type = "text";
    note.id = `note-${rec.id}`;
    note.placeholder = "e.g. Bedroom at night, street-side window";
    note.maxLength = 200;
    note.value = rec.note || "";
    let t;
    note.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(() => {
        rec.note = note.value.trim();
        Store.put(rec).catch(() => {});
        const meta = note.closest("details").querySelector(".rec-meta");
        meta.textContent = metaText(rec);
      }, 400);
    });
    noteLabel.appendChild(note);
    body.appendChild(noteLabel);

    const actions = make("div", "rec-actions");
    if (hasLoc(rec)) {
      const show = make("button", null, "Show on map");
      show.type = "button";
      show.addEventListener("click", () => focusOnMap(rec));
      actions.appendChild(show);
    }
    const csv = make("button", null, "Download readings (CSV)");
    csv.type = "button";
    csv.addEventListener("click", () => download(`recording-${fileStamp(rec.start)}.csv`, readingsCsv([rec]), "text/csv"));
    actions.appendChild(csv);

    const del = make("button", "danger", "Delete");
    del.type = "button";
    let armed = null;
    del.addEventListener("click", async () => {
      if (!armed) {
        del.textContent = "Tap again to delete";
        armed = setTimeout(() => { armed = null; del.textContent = "Delete"; }, 4000);
        return;
      }
      clearTimeout(armed);
      items = items.filter((r) => r.id !== rec.id);
      openIds.delete(rec.id);
      await Store.remove(rec.id).catch(() => {});
      render();
    });
    actions.appendChild(del);
    body.appendChild(actions);
    return body;
  }

  function drawMiniChart(canvas, rec) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.getBoundingClientRect().width, h = 120;
    if (!w) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const c = canvas.getContext("2d");
    c.setTransform(dpr, 0, 0, dpr, 0, 0);

    const vals = rec.samples.map((s) => s.db);
    const lo = Math.floor((Math.min(...vals) - 5) / 10) * 10;
    const hi = Math.ceil((Math.max(...vals) + 5) / 10) * 10;
    const padL = 30, padR = 6, padT = 6, padB = 16;
    const pw = w - padL - padR, ph = h - padT - padB;
    const x = (i) => padL + (vals.length > 1 ? (pw * i) / (vals.length - 1) : pw / 2);
    const y = (v) => padT + ph * (1 - (v - lo) / (hi - lo));

    c.font = `10px ${cssVar("--font-mono")}`;
    c.strokeStyle = cssVar("--line");
    c.fillStyle = cssVar("--muted");
    c.lineWidth = 1;
    c.textBaseline = "middle";
    c.textAlign = "right";
    const step = hi - lo > 40 ? 20 : 10;
    for (let v = lo; v <= hi; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      c.beginPath(); c.moveTo(padL, yy); c.lineTo(w - padR, yy); c.stroke();
      c.fillText(String(v), padL - 5, yy);
    }
    c.textAlign = "left";
    c.textBaseline = "alphabetic";
    c.fillText("0 s", padL, h - 3);
    c.textAlign = "right";
    c.fillText(durText(vals.length), w - padR, h - 3);

    const accent = cssVar("--accent");
    c.beginPath();
    vals.forEach((v, i) => (i ? c.lineTo(x(i), y(v)) : c.moveTo(x(i), y(v))));
    c.strokeStyle = accent;
    c.lineWidth = 1.5;
    c.lineJoin = "round";
    c.stroke();
  }

  // ----- map -----
  function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (!leafletPromise) {
      leafletPromise = new Promise((resolve, reject) => {
        const css = document.createElement("link");
        css.rel = "stylesheet";
        css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
        document.head.appendChild(css);
        const s = document.createElement("script");
        s.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
        s.onload = () => resolve(window.L);
        s.onerror = () => { leafletPromise = null; reject(new Error("Leaflet failed to load")); };
        document.head.appendChild(s);
      });
    }
    return leafletPromise;
  }

  async function renderMap() {
    const located = items.filter(hasLoc);
    ui.mapBox.hidden = located.length === 0;
    if (!located.length) return;

    let L;
    try {
      L = await loadLeaflet();
    } catch (_) {
      ui.map.hidden = true;
      ui.mapMsg.textContent = "The map couldn't load (are you offline?). Locations are still saved and included in exports.";
      ui.mapMsg.hidden = false;
      return;
    }
    ui.map.hidden = false;
    ui.mapMsg.hidden = true;

    if (!map) {
      map = L.map(ui.map, { scrollWheelZoom: false });
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);
      markerLayer = L.layerGroup().addTo(map);
    }
    markerLayer.clearLayers();
    if (trackLayer) { trackLayer.remove(); trackLayer = null; }
    markers.clear();

    for (const rec of located) {
      const color = levelColorValue(rec.leq);
      const m = L.circleMarker([rec.location.lat, rec.location.lon], {
        radius: 9, color: cssVar("--panel"), weight: 2, fillColor: color, fillOpacity: 0.9,
      });
      const pop = make("div", "map-pop");
      pop.appendChild(make("strong", null, `${num(rec.leq)} ${unitFor(rec)}`));
      pop.appendChild(make("div", null, dateText(rec.start)));
      pop.appendChild(make("div", null, `${durText(rec.durationSec)} · max ${num(rec.max)}`));
      if (rec.note) pop.appendChild(make("div", null, rec.note));
      m.bindPopup(pop);
      m.on("click", () => openItem(rec.id));
      m.addTo(markerLayer);
      markers.set(rec.id, m);
    }
    const bounds = L.latLngBounds(located.map((r) => [r.location.lat, r.location.lon]));
    map.fitBounds(bounds, { padding: [30, 30], maxZoom: 16 });
    setTimeout(() => map.invalidateSize(), 0);
  }

  function openItem(id) {
    const det = ui.list.querySelector(`details[data-id="${CSS.escape(id)}"]`);
    if (det && !det.open) det.open = true;
  }

  function focusOnMap(rec) {
    if (!map) return;
    const L = window.L;
    if (trackLayer) { trackLayer.remove(); trackLayer = null; }
    const pts = rec.samples.filter((s) => Number.isFinite(s.lat)).map((s) => [s.lat, s.lon]);
    if (pts.length > 1 && L.latLngBounds(pts).getNorthEast().distanceTo(L.latLngBounds(pts).getSouthWest()) > 15) {
      trackLayer = L.polyline(pts, { color: cssVar("--accent"), weight: 3, opacity: 0.8 }).addTo(map);
      map.fitBounds(trackLayer.getBounds(), { padding: [30, 30], maxZoom: 18 });
    } else {
      map.setView([rec.location.lat, rec.location.lon], 17);
    }
    const m = markers.get(rec.id);
    if (m) m.openPopup();
    ui.mapBox.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // ----- export -----
  function csvCell(v) {
    if (v == null) return "";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  const csvRow = (arr) => arr.map(csvCell).join(",");
  const fixed = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : "");

  function summaryCsv(list) {
    const rows = [csvRow(["recording_id", "start", "end", "duration_s", "weighting", "response", "leq_db", "min_db", "max_db", "peak_db",
      "calibration_offset_db", "latitude", "longitude", "accuracy_m", "note", "status"])];
    for (const r of list) {
      rows.push(csvRow([r.id, r.start, r.end, r.durationSec, r.weighting, r.response, fixed(r.leq, 1), fixed(r.min, 1), fixed(r.max, 1),
        fixed(r.peak, 1), fixed(r.offset, 1), hasLoc(r) ? r.location.lat.toFixed(6) : "", hasLoc(r) ? r.location.lon.toFixed(6) : "",
        hasLoc(r) ? fixed(r.location.accuracy, 0) : "", r.note || "", r.status]));
    }
    return rows.join("\r\n") + "\r\n";
  }

  function readingsCsv(list) {
    const rows = [csvRow(["recording_id", "time", "elapsed_s", "level_db", "weighting", "latitude", "longitude", "note"])];
    for (const r of [...list].reverse()) {
      const t0 = new Date(r.start).getTime();
      for (const s of r.samples) {
        rows.push(csvRow([r.id, new Date(t0 + s.t * 1000).toISOString(), s.t, s.db.toFixed(1), r.weighting,
          Number.isFinite(s.lat) ? s.lat.toFixed(6) : "", Number.isFinite(s.lon) ? s.lon.toFixed(6) : "", r.note || ""]));
      }
    }
    return rows.join("\r\n") + "\r\n";
  }

  function fileStamp(iso) {
    return (iso || new Date().toISOString()).slice(0, 16).replace(/[:T]/g, "-");
  }

  function download(name, text, type) {
    const blob = new Blob([text], { type: `${type};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  ui.summaryCsv.addEventListener("click", () => download(`sound-summary-${fileStamp()}.csv`, summaryCsv(items), "text/csv"));
  ui.readingsCsv.addEventListener("click", () => download(`sound-readings-${fileStamp()}.csv`, readingsCsv(items), "text/csv"));
  ui.json.addEventListener("click", () =>
    download(`sound-recordings-${fileStamp()}.json`, JSON.stringify({ app: "Sound Level Meter", exported: new Date().toISOString(), recordings: items }, null, 2), "application/json"));

  let deleteAllTimer = null;
  function resetDeleteAll() {
    clearTimeout(deleteAllTimer);
    deleteAllTimer = null;
    ui.deleteAll.textContent = "Delete all";
  }
  ui.deleteAll.addEventListener("click", async () => {
    if (!deleteAllTimer) {
      ui.deleteAll.textContent = `Tap again to delete ${items.length}`;
      deleteAllTimer = setTimeout(resetDeleteAll, 4000);
      return;
    }
    items = [];
    openIds.clear();
    await Store.clear().catch(() => {});
    render();
  });

  // Redraw open mini charts when the theme changes so their colours follow it.
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    for (const cv of ui.list.querySelectorAll("canvas.rec-chart")) {
      const rec = items.find((r) => r.id === cv.dataset.id);
      if (rec) drawMiniChart(cv, rec);
    }
  });

  return { init, checkpoint, finish, warnStorage, render };
})();
