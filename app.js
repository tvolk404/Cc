"use strict";

// ---------- Config ----------
const SCALE_MIN = 20;          // dB, left edge of the bar and bottom of the chart
const SCALE_MAX = 120;         // dB, right edge / top
const DEFAULT_OFFSET = 100;    // dBFS -> approximate dB SPL for a typical phone/laptop mic
const HISTORY_SECONDS = 60;
const REPORTS_PER_SECOND = 20; // must match meter-worklet.js
const HISTORY_LEN = HISTORY_SECONDS * REPORTS_PER_SECOND;
const OFFSET_KEY = "slm.offset";
const FLOOR = 1e-12;           // mean-square floor (-120 dBFS)

// ---------- Elements ----------
const $ = (id) => document.getElementById(id);
const el = {
  status: $("status"), modeLabel: $("modeLabel"), value: $("value"), unit: $("unit"),
  zone: $("zone"), barFill: $("barFill"), barPeak: $("barPeak"), barScale: $("barScale"),
  start: $("startBtn"), reset: $("resetBtn"), error: $("error"),
  sMin: $("sMin"), sLeq: $("sLeq"), sMax: $("sMax"), sPeak: $("sPeak"), sDur: $("sDur"),
  chart: $("chart"), exposure: $("exposure"), ref: $("ref"),
  offset: $("offset"), offsetOut: $("offsetOut"), offsetReset: $("offsetReset"), raw: $("raw"),
};

// ---------- State ----------
const state = {
  running: false,
  weighting: "A",
  response: "fast",
  offset: loadOffset(),
  ctx: null, stream: null, source: null, weightNode: null, meter: null, sink: null,
  wakeLock: null,
  // all levels below are kept in dBFS; the offset is applied when drawing
  current: null,
  min: Infinity, max: -Infinity, peak: -Infinity,
  totalSum: 0, totalN: 0,
  reports: 0,
  history: new Float32Array(HISTORY_LEN).fill(NaN),
  historyPos: 0,
};

// ---------- Helpers ----------
const toDb = (ms) => 10 * Math.log10(Math.max(ms, FLOOR));
const fmt = (db) => (Number.isFinite(db) ? (db + state.offset).toFixed(1) : "--");
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pct = (spl) => ((clamp(spl, SCALE_MIN, SCALE_MAX) - SCALE_MIN) / (SCALE_MAX - SCALE_MIN)) * 100;

function loadOffset() {
  try {
    const v = parseFloat(localStorage.getItem(OFFSET_KEY));
    if (Number.isFinite(v)) return v;
  } catch (_) { /* storage unavailable */ }
  return DEFAULT_OFFSET;
}
function saveOffset(v) {
  try { localStorage.setItem(OFFSET_KEY, String(v)); } catch (_) { /* ignore */ }
}

function zoneFor(spl) {
  if (spl < 50) return { label: "Quiet", color: "var(--ok)" };
  if (spl < 70) return { label: "Moderate", color: "var(--ok)" };
  if (spl < 85) return { label: "Loud", color: "var(--warn)" };
  if (spl < 100) return { label: "Very loud: risk with long exposure", color: "var(--danger)" };
  return { label: "Dangerous: protect your hearing", color: "var(--danger)" };
}

function formatDuration(seconds) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

function safeTimeText(leqSpl) {
  // NIOSH REL: 85 dB(A) for 8 h, 3 dB exchange rate
  const hours = 8 / Math.pow(2, (leqSpl - 85) / 3);
  if (hours >= 24) return "No daily limit at this level";
  if (hours >= 1) {
    const h = Math.floor(hours);
    const m = Math.round((hours - h) * 60);
    return m ? `${h} h ${m} min per day` : `${h} h per day`;
  }
  const mins = hours * 60;
  if (mins >= 1) return `${Math.round(mins)} min per day`;
  return `${Math.max(1, Math.round(mins * 60))} s per day`;
}

// ---------- A-weighting filter (IEC 61672) ----------
// Analog A-weighting is: two zeros-at-origin + double pole at 20.6 Hz,
// one pole each at 107.7 Hz and 737.9 Hz, and a double pole at 12194 Hz.
// Each pair maps onto one Web Audio biquad. Biquad Q for lowpass/highpass
// is given in dB, so linear Q values are converted with 20*log10(Q).
function createAWeighting(ctx) {
  const qDb = (q) => 20 * Math.log10(q);
  const f2 = 107.65265, f3 = 737.86223;
  const f23 = Math.sqrt(f2 * f3);

  const nodes = [
    new BiquadFilterNode(ctx, { type: "highpass", frequency: 20.598997, Q: qDb(0.5) }),
    new BiquadFilterNode(ctx, { type: "highpass", frequency: f23, Q: qDb(f23 / (f2 + f3)) }),
  ];
  if (12194.217 < ctx.sampleRate * 0.45) {
    nodes.push(new BiquadFilterNode(ctx, { type: "lowpass", frequency: 12194.217, Q: qDb(0.5) }));
  }

  // Normalise so the response is exactly 0 dB at 1 kHz.
  const f = new Float32Array([1000]);
  const mag = new Float32Array(1);
  const phase = new Float32Array(1);
  let g = 1;
  for (const n of nodes) { n.getFrequencyResponse(f, mag, phase); g *= mag[0]; }
  const gain = new GainNode(ctx, { gain: 1 / g });

  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  nodes[nodes.length - 1].connect(gain);
  return { input: nodes[0], output: gain };
}

// ---------- Audio ----------
async function start() {
  hideError();
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError("The microphone only works on a secure page. Open this app over https:// or from http://localhost.");
    return;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || !window.AudioWorkletNode) {
    showError("This browser does not support the Web Audio features this meter needs. Try a current Chrome, Edge, Firefox or Safari.");
    return;
  }

  setStatus("starting", "Starting…");
  el.start.disabled = true;

  // Create the context inside the click so mobile browsers allow audio.
  const ctx = new Ctx({ latencyHint: "interactive" });
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    });
    await ctx.audioWorklet.addModule("meter-worklet.js");
    if (ctx.state === "suspended") await ctx.resume();

    state.ctx = ctx;
    state.stream = stream;
    state.source = ctx.createMediaStreamSource(stream);
    state.weightNode = createAWeighting(ctx);
    state.meter = new AudioWorkletNode(ctx, "level-meter", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
    });
    // Keep the meter in the rendering graph without making any sound.
    state.sink = new GainNode(ctx, { gain: 0 });
    state.meter.connect(state.sink).connect(ctx.destination);
    state.weightNode.output.connect(state.meter);
    routeSource();

    state.meter.port.onmessage = (e) => onReport(e.data);
    ctx.onstatechange = () => {
      if (ctx.state === "suspended" && state.running) setStatus("idle", "Paused by the system. Tap Start");
    };
    stream.getAudioTracks()[0].addEventListener("ended", () => {
      if (state.running) { stop(); showError("The microphone was disconnected."); }
    });

    state.running = true;
    resetStats();
    setStatus("live", "Measuring");
    el.start.textContent = "Stop";
    el.start.disabled = false;
    requestWakeLock();
  } catch (err) {
    ctx.close().catch(() => {});
    el.start.disabled = false;
    setStatus("error", "Not measuring");
    const name = err && err.name;
    if (name === "NotAllowedError" || name === "SecurityError") {
      showError("Microphone access was blocked. Allow it for this site in your browser settings, then press Start again.");
    } else if (name === "NotFoundError" || name === "OverconstrainedError") {
      showError("No microphone was found. Connect one and press Start again.");
    } else if (name === "NotReadableError") {
      showError("The microphone is in use by another app. Close that app and press Start again.");
    } else {
      showError(`Could not start the microphone (${(err && err.message) || name || "unknown error"}).`);
    }
  }
}

function stop() {
  state.running = false;
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  if (state.ctx) state.ctx.close().catch(() => {});
  state.ctx = state.stream = state.source = state.weightNode = state.meter = state.sink = null;
  if (state.wakeLock) { state.wakeLock.release().catch(() => {}); state.wakeLock = null; }
  setStatus("idle", "Stopped");
  el.start.textContent = "Start";
  el.barPeak.style.opacity = "0";
}

function routeSource() {
  if (!state.source) return;
  state.source.disconnect();
  state.source.connect(state.weighting === "A" ? state.weightNode.input : state.meter);
}

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator) state.wakeLock = await navigator.wakeLock.request("screen");
  } catch (_) { /* not granted; fine */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.running && !state.wakeLock) requestWakeLock();
});

// ---------- Measurements ----------
function onReport({ fast, slow, sum, n, peak }) {
  if (!state.running) return;
  const level = toDb(state.response === "fast" ? fast : slow);
  state.current = level;
  state.reports++;

  state.totalSum += sum;
  state.totalN += n;
  const peakDb = 20 * Math.log10(Math.max(peak, 1e-6));
  if (peakDb > state.peak) state.peak = peakDb;

  // Let the integrator settle before recording min/max.
  const settle = state.response === "fast" ? 10 : 40;
  if (state.reports > settle) {
    if (level < state.min) state.min = level;
    if (level > state.max) state.max = level;
  }

  state.history[state.historyPos] = level;
  state.historyPos = (state.historyPos + 1) % HISTORY_LEN;

  renderBar();
  if (state.reports % 4 === 1) renderNumbers(); // digits refresh ~5x per second
}

function resetStats() {
  state.min = Infinity; state.max = -Infinity; state.peak = -Infinity;
  state.totalSum = 0; state.totalN = 0; state.reports = 0;
  state.history.fill(NaN); state.historyPos = 0;
  if (state.meter) state.meter.port.postMessage("reset");
  renderNumbers();
}

function leq() {
  return state.totalN > 0 ? toDb(state.totalSum / state.totalN) : NaN;
}

// ---------- Rendering ----------
function setStatus(kind, text) {
  el.status.dataset.state = kind;
  el.status.textContent = text;
}
function showError(msg) { el.error.textContent = msg; el.error.hidden = false; }
function hideError() { el.error.hidden = true; }

function renderMode() {
  const w = state.weighting === "A" ? "A-weighted" : "Z (unweighted)";
  const r = state.response === "fast" ? "Fast" : "Slow";
  el.modeLabel.textContent = `${w} · ${r}`;
  el.unit.textContent = state.weighting === "A" ? "dB(A)" : "dB(Z)";
}

function renderBar() {
  if (state.current == null) return;
  const spl = state.current + state.offset;
  el.barFill.style.clipPath = `inset(0 ${100 - pct(spl)}% 0 0)`;
  if (Number.isFinite(state.max)) {
    el.barPeak.style.left = `calc(${pct(state.max + state.offset)}% - 1px)`;
    el.barPeak.style.opacity = "0.7";
  }
}

function renderNumbers() {
  const root = document.documentElement;
  if (state.running && state.current != null) {
    const spl = state.current + state.offset;
    const z = zoneFor(spl);
    el.value.textContent = spl.toFixed(1);
    el.zone.textContent = z.label;
    root.style.setProperty("--level", z.color);
    el.raw.textContent = state.current.toFixed(1);

    const near = clamp(Math.round(spl / 10) * 10, 20, 120);
    for (const li of el.ref.children) li.classList.toggle("on", Number(li.dataset.db) === near);
  } else if (!state.running) {
    root.style.removeProperty("--level");
  }

  el.sMin.textContent = fmt(state.min);
  el.sMax.textContent = fmt(state.max);
  el.sPeak.textContent = fmt(state.peak);
  const L = leq();
  el.sLeq.textContent = fmt(L);
  el.sDur.textContent = formatDuration(state.ctx ? state.totalN / state.ctx.sampleRate : 0);

  if (Number.isFinite(L) && state.totalN > 0) {
    const text = safeTimeText(L + state.offset);
    el.exposure.textContent = state.weighting === "A" ? text : `${text} (switch to A-weighting for a proper estimate)`;
  }
}

function renderScale() {
  el.barScale.textContent = "";
  for (let db = SCALE_MIN; db <= SCALE_MAX; db += 20) {
    const s = document.createElement("span");
    s.style.left = `${pct(db)}%`;
    s.textContent = db;
    el.barScale.appendChild(s);
  }
}

// ---------- Chart ----------
const chart = { ctx: el.chart.getContext("2d"), w: 0, h: 0, colors: {} };

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  const get = (n) => cs.getPropertyValue(n).trim();
  chart.colors = {
    line: get("--line"), muted: get("--muted"), accent: get("--accent"), danger: get("--danger"),
    font: `11px ${get("--font-mono")}`,
  };
}

function sizeChart() {
  const dpr = window.devicePixelRatio || 1;
  const rect = el.chart.getBoundingClientRect();
  chart.w = rect.width;
  chart.h = rect.height;
  el.chart.width = Math.round(rect.width * dpr);
  el.chart.height = Math.round(rect.height * dpr);
  chart.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawChart() {
  const c = chart.ctx, { w, h, colors } = chart;
  if (!w) return;
  const padL = 34, padR = 8, padT = 8, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  const y = (spl) => padT + ph * (1 - (clamp(spl, SCALE_MIN, SCALE_MAX) - SCALE_MIN) / (SCALE_MAX - SCALE_MIN));

  c.clearRect(0, 0, w, h);
  c.font = colors.font;
  c.textBaseline = "middle";

  // Grid
  c.lineWidth = 1;
  for (let db = SCALE_MIN; db <= SCALE_MAX; db += 20) {
    const yy = Math.round(y(db)) + 0.5;
    c.strokeStyle = colors.line;
    c.beginPath(); c.moveTo(padL, yy); c.lineTo(w - padR, yy); c.stroke();
    c.fillStyle = colors.muted;
    c.textAlign = "right";
    c.fillText(String(db), padL - 6, yy);
  }
  c.textAlign = "center";
  c.textBaseline = "alphabetic";
  for (let s = 0; s <= HISTORY_SECONDS; s += 15) {
    const xx = padL + pw * (1 - s / HISTORY_SECONDS);
    c.fillStyle = colors.muted;
    c.fillText(s === 0 ? "now" : `-${s}s`, clamp(xx, padL + 12, w - padR - 12), h - 4);
  }

  // 85 dB threshold
  c.save();
  c.setLineDash([4, 4]);
  c.strokeStyle = colors.danger;
  c.globalAlpha = 0.7;
  const y85 = Math.round(y(85)) + 0.5;
  c.beginPath(); c.moveTo(padL, y85); c.lineTo(w - padR, y85); c.stroke();
  c.restore();

  // Series (oldest -> newest, right edge is now)
  const pts = [];
  for (let i = 0; i < HISTORY_LEN; i++) {
    const v = state.history[(state.historyPos + i) % HISTORY_LEN];
    if (Number.isNaN(v)) continue;
    pts.push([padL + (pw * i) / (HISTORY_LEN - 1), y(v + state.offset)]);
  }
  if (pts.length > 1) {
    c.beginPath();
    c.moveTo(pts[0][0], padT + ph);
    for (const [px, py] of pts) c.lineTo(px, py);
    c.lineTo(pts[pts.length - 1][0], padT + ph);
    c.closePath();
    c.fillStyle = colors.accent;
    c.globalAlpha = 0.14;
    c.fill();
    c.globalAlpha = 1;

    c.beginPath();
    pts.forEach(([px, py], i) => (i ? c.lineTo(px, py) : c.moveTo(px, py)));
    c.strokeStyle = colors.accent;
    c.lineWidth = 1.5;
    c.lineJoin = "round";
    c.stroke();

    const [lx, ly] = pts[pts.length - 1];
    c.beginPath();
    c.arc(lx, ly, 3, 0, Math.PI * 2);
    c.fillStyle = colors.accent;
    c.fill();
  }
}

function loop() {
  drawChart();
  requestAnimationFrame(loop);
}

// ---------- Wiring ----------
el.start.addEventListener("click", () => (state.running ? stop() : start()));
el.reset.addEventListener("click", resetStats);

document.querySelectorAll('input[name="weighting"]').forEach((r) =>
  r.addEventListener("change", () => {
    state.weighting = r.value;
    routeSource();
    renderMode();
    resetStats(); // A and Z readings are different quantities
  })
);
document.querySelectorAll('input[name="response"]').forEach((r) =>
  r.addEventListener("change", () => {
    state.response = r.value;
    state.min = Infinity; state.max = -Infinity; state.reports = 0;
    renderMode();
    renderNumbers();
  })
);

function renderOffset() {
  el.offset.value = String(state.offset);
  el.offsetOut.textContent = `${state.offset >= 0 ? "+" : ""}${state.offset.toFixed(1)} dB`;
}
el.offset.addEventListener("input", () => {
  state.offset = parseFloat(el.offset.value);
  saveOffset(state.offset);
  renderOffset();
  renderNumbers();
  renderBar();
});
el.offsetReset.addEventListener("click", () => {
  state.offset = DEFAULT_OFFSET;
  saveOffset(state.offset);
  renderOffset();
  renderNumbers();
  renderBar();
});

new ResizeObserver(sizeChart).observe(el.chart);
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColors);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(readColors);

renderScale();
renderOffset();
renderMode();
readColors();
sizeChart();
renderNumbers();
loop();
