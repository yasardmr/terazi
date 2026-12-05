// app.js — Terazi Tanıma: kamera, öğretme, tanıma, karşılaştırma ve R4'e PLU gönderme.
import { db, openDB } from './db.js';
import { MODELS, DEFAULT_MODEL, createEngine, rankProducts, gpuInfo, expectedSizeMB } from './embed.js';
import { R4Link } from './ble.js';

const APP_VERSION = '1.0.0';
const SQ = 256; // öğretme fotoğrafının ve modele giden görüntünün kenar uzunluğu (piksel)

// ---------- Küçük yardımcılar ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trLower = (s) => String(s ?? '').toLocaleLowerCase('tr');
const nowTime = () => new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

let toastTimer = null;
function toast(msg, kind = 'info', ms = 2800) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (kind === 'err' ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// Aynı anda tek bir model hesabı yapılsın diye sıraya koyar.
let chain = Promise.resolve();
function exclusive(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

// ---------- Diyaloglar ----------
let closeCurrentModal = null;
function openModal(html, { onMount, dismissable = true } = {}) {
  closeCurrentModal?.(null);
  return new Promise((resolve) => {
    const modal = $('#modal');
    const box = $('#mbox');
    box.innerHTML = html;
    modal.hidden = false;
    let closed = false;
    const close = (value) => {
      if (closed) return;
      closed = true;
      modal.hidden = true;
      box.innerHTML = '';
      closeCurrentModal = null;
      resolve(value);
    };
    closeCurrentModal = close;
    modal.onclick = (e) => { if (e.target === modal && dismissable) close(null); };
    onMount?.(box, close);
  });
}

function confirmDialog(text, okText = 'Tamam', danger = false) {
  return openModal(
    `<p class="mtext">${esc(text)}</p><div class="mrow"><button class="btn ghost" type="button" data-v="0">Vazgeç</button><button class="btn${danger ? ' danger' : ''}" type="button" data-v="1">${esc(okText)}</button></div>`,
    { onMount: (box, close) => $$('[data-v]', box).forEach((b) => { b.onclick = () => close(b.dataset.v === '1'); }) },
  );
}

function keypadHTML() {
  return `<div class="keypad">${['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', '✓'].map((k) => `<button type="button" data-k="${k}">${k}</button>`).join('')}</div>`;
}

// PIN sorar; doğruysa true döner.
function pinDialog(title = 'Yönetim PIN\'i', expected = settings.pin) {
  return openModal(`<h2>${esc(title)}</h2><div class="dots" id="dots"></div>${keypadHTML()}<div class="mrow"><button class="btn ghost" type="button" data-close>Vazgeç</button></div>`, {
    onMount: (box, close) => {
      let entered = '';
      const draw = () => { $('#dots', box).innerHTML = Array.from({ length: Math.max(4, entered.length) }, (_, i) => `<i class="${i < entered.length ? 'on' : ''}"></i>`).join(''); };
      draw();
      $('.keypad', box).onclick = (e) => {
        const k = e.target.closest('[data-k]')?.dataset.k;
        if (!k) return;
        if (k === '⌫') entered = entered.slice(0, -1);
        else if (k === '✓') {
          if (expected === null) { close(entered); return; }
          if (entered === expected) close(true);
          else { entered = ''; toast('PIN yanlış', 'err'); }
        } else if (entered.length < 8) entered += k;
        draw();
        if (expected && entered === expected) close(true);
      };
      $('[data-close]', box).onclick = () => close(expected === null ? null : false);
    },
  });
}

function formDialog(title, fields, okText = 'Kaydet') {
  return openModal(`<h2>${esc(title)}</h2>${fields.map((f) => `<label class="f" for="fd_${f.name}">${esc(f.label)}</label>${f.type === 'textarea'
    ? `<textarea id="fd_${f.name}" placeholder="${esc(f.placeholder || '')}">${esc(f.value || '')}</textarea>`
    : `<input type="text" id="fd_${f.name}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}" ${f.numeric ? 'inputmode="numeric"' : ''} autocomplete="off">`}`).join('')}
    <div class="mrow"><button class="btn ghost" type="button" data-v="0">Vazgeç</button><button class="btn" type="button" data-v="1">${esc(okText)}</button></div>`, {
    onMount: (box, close) => {
      $$('[data-v]', box).forEach((b) => {
        b.onclick = () => {
          if (b.dataset.v === '0') return close(null);
          const out = {};
          for (const f of fields) out[f.name] = $(`#fd_${f.name}`, box).value.trim();
          close(out);
        };
      });
      setTimeout(() => $('input,textarea', box)?.focus(), 50);
    },
  });
}

// ---------- Ayarlar ----------
const DEFAULTS = {
  model: DEFAULT_MODEL,
  roi: { x: 0.1, y: 0.08, w: 0.8, h: 0.84 },
  autoDetect: true,
  sensitivity: 50,
  topN: 4,
  minScore: 60,         // güven eşiği (%): altındaki tahminler "emin değil" sayılır
  pin: '',
  pluDigits: 4,
  digitMode: 'D',
  afterPlu: '',
  keepAwake: true,
  cameraId: '',
  compareKeys: ['mobilenet-v3-large', 'dinov2-base', 'dinov3-base', 'siglip2-base'],
  comparePerProduct: 6,
  enhance: false,        // buğu düzeltme (poşet buğusuna karşı yerel kontrast artırma)
  compareEnhance: true,  // karşılaştırmada her modeli buğu düzeltmeyle de dene
};

// Parmak izleri model ve buğu düzeltme ayarına göre ayrı saklanır.
const variantOf = (model = settings.model, enhance = settings.enhance) => (enhance ? model + '+bugu' : model);
const variantName = (model, enhance) => MODELS[model].name + (enhance ? ' + buğu düzeltme' : '');
let settings = structuredClone(DEFAULTS);
let emptyRef = null;

async function loadSettings() {
  const s = await db.get('settings', 'main').catch(() => null);
  settings = { ...structuredClone(DEFAULTS), ...(s || {}) };
  settings.roi = { ...DEFAULTS.roi, ...(s?.roi || {}) };
  if (!MODELS[settings.model]) settings.model = DEFAULT_MODEL;
  settings.compareKeys = (settings.compareKeys || []).filter((k) => MODELS[k]);
  emptyRef = await db.get('settings', 'emptyRef').catch(() => null);
}
const saveSettings = () => db.put('settings', settings, 'main').catch((e) => console.warn(e));

// ---------- Ürünler ----------
let products = [];
const counts = new Map();
const thumbs = new Map();

async function refreshProducts() {
  const list = await db.getAll('products');
  list.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  for (const url of thumbs.values()) URL.revokeObjectURL(url);
  thumbs.clear();
  counts.clear();
  for (const p of list) {
    counts.set(p.id, await db.countBy('photos', 'productId', p.id));
    const first = await db.firstBy('photos', 'productId', p.id);
    if (first) thumbs.set(p.id, URL.createObjectURL(first.blob));
  }
  products = list;
  renderStart();
}

const productById = (id) => products.find((p) => p.id === id);
const totalPhotos = () => [...counts.values()].reduce((a, b) => a + b, 0);

function thumbHTML(p) {
  const url = thumbs.get(p.id);
  return url ? `<img src="${url}" alt="">` : `<span class="ph" aria-hidden="true"></span>`;
}

function cleanPLU(v) {
  return String(v ?? '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
}

async function addProduct(name, plu) {
  name = String(name || '').trim();
  plu = cleanPLU(plu);
  if (!name) throw new Error('Ürün adı boş olamaz');
  if (!plu || plu.length > 6) throw new Error('PLU 1–6 haneli bir sayı olmalı');
  return db.add('products', { name, plu, createdAt: Date.now() });
}

// ---------- Kamera ve tepsi alanı ----------
const video = $('#video');
let stream = null;

async function startCamera() {
  const msg = $('#camMsg');
  if (!navigator.mediaDevices?.getUserMedia) {
    msg.textContent = 'Bu tarayıcı kamerayı desteklemiyor.';
    return;
  }
  try {
    stream?.getTracks().forEach((t) => t.stop());
    const v = settings.cameraId ? { deviceId: { exact: settings.cameraId } } : { facingMode: { ideal: 'environment' } };
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...v, width: { ideal: 1280 }, height: { ideal: 960 } } });
    for (const el of $$('video')) attachStream(el);
    msg.textContent = '';
  } catch (e) {
    msg.textContent = e.name === 'NotAllowedError'
      ? 'Kameraya izin verilmedi. Tarayıcının site ayarlarından kameraya izin verin.'
      : 'Kamera açılamadı: ' + e.message;
  }
}

function attachStream(el) {
  if (!stream) return;
  el.srcObject = stream;
  el.play().catch(() => {});
}

video.addEventListener('loadedmetadata', () => {
  if (video.videoWidth) document.documentElement.style.setProperty('--ar', `${video.videoWidth} / ${video.videoHeight}`);
  for (const w of $$('.vwrap')) w.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
});

function placeRoi(el) {
  const r = settings.roi;
  el.style.left = r.x * 100 + '%';
  el.style.top = r.y * 100 + '%';
  el.style.width = r.w * 100 + '%';
  el.style.height = r.h * 100 + '%';
}
const renderRois = () => $$('.roi').forEach(placeRoi);

// Tepsi alanını kare bir tuvale çizer (kenarlar gri boşlukla doldurulur).
function grabSquare(canvas) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  canvas.width = canvas.height = SQ;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const r = settings.roi;
  const sx = r.x * vw, sy = r.y * vh, sw = r.w * vw, sh = r.h * vh;
  ctx.fillStyle = '#7f7f7f';
  ctx.fillRect(0, 0, SQ, SQ);
  const s = Math.min(SQ / sw, SQ / sh);
  const dw = sw * s, dh = sh * s;
  ctx.drawImage(video, sx, sy, sw, sh, (SQ - dw) / 2, (SQ - dh) / 2, dw, dh);
  return canvas;
}

async function blobToCanvas(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = c.height = SQ;
  c.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, 0, SQ, SQ);
  bmp.close?.();
  return c;
}

// Buğu düzeltme: poşetin gri/beyaz örtüsünü kaldırıp rengi canlandırır.
// Her karede en koyu ve en açık değerleri bulup aralığı açar, sonra doygunluğu artırır.
// Öğretme fotoğrafına da canlı görüntüye de aynı işlem uygulanır; orijinal fotoğraflar değişmez.
const enhCanvas = document.createElement('canvas');
function enhanceCanvas(src) {
  const w = src.width, h = src.height;
  enhCanvas.width = w;
  enhCanvas.height = h;
  const ctx = enhCanvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  const n = w * h;
  // Her renk kanalı kendi aralığında açılır: buğuyu da poşetin renk kaymasını (ör. yeşil) da azaltır.
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < d.length; i += 4) { hist[0][d[i]]++; hist[1][d[i + 1]]++; hist[2][d[i + 2]]++; }
  const lo = [0, 0, 0], k = [1, 1, 1];
  for (let c = 0; c < 3; c++) {
    let acc = 0, l = 0, h = 255;
    for (let v = 0; v < 256; v++) { acc += hist[c][v]; if (acc >= n * 0.02) { l = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[c][v]; if (acc >= n * 0.01) { h = v; break; } }
    lo[c] = l;
    k[c] = 255 / Math.max(h - l, 60); // çok düz karede gürültüyü büyütme
  }
  const sat = 1.2;
  for (let i = 0; i < d.length; i += 4) {
    let r = (d[i] - lo[0]) * k[0], g = (d[i + 1] - lo[1]) * k[1], b = (d[i + 2] - lo[2]) * k[2];
    const y = r * 0.299 + g * 0.587 + b * 0.114;
    r = y + (r - y) * sat;
    g = y + (g - y) * sat;
    b = y + (b - y) * sat;
    d[i] = r < 0 ? 0 : r > 255 ? 255 : r;
    d[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
    d[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
  }
  ctx.putImageData(img, 0, 0);
  return enhCanvas;
}
const prep = (canvas, enhance) => (enhance ? enhanceCanvas(canvas) : canvas);

const detCanvas = document.createElement('canvas');
detCanvas.width = detCanvas.height = 32;
const detCtx = detCanvas.getContext('2d', { willReadFrequently: true });

function sampleGray() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;
  const r = settings.roi;
  detCtx.drawImage(video, r.x * vw, r.y * vh, r.w * vw, r.h * vh, 0, 0, 32, 32);
  const d = detCtx.getImageData(0, 0, 32, 32).data;
  const g = new Float32Array(1024);
  for (let i = 0, j = 0; i < 1024; i++, j += 4) g[i] = d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114;
  return g;
}

function meanAbs(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

// ---------- Model motoru ve parmak izi dizini ----------
const eng = { key: null, engine: null, loading: null, error: null, progress: null };
const index = { model: null, items: [] };
const job = { running: false, done: 0, total: 0 };
const cmp = { running: false, status: '', results: [], progress: 0 };

async function ensureEngine(key) {
  if (eng.key === key && eng.engine) return eng.engine;
  if (eng.key === key && eng.loading) return eng.loading;
  const old = eng.engine;
  eng.key = key;
  eng.engine = null;
  eng.error = null;
  eng.progress = null;
  const loading = (async () => {
    if (old) await exclusive(() => old.dispose());
    const e = await createEngine(key, (p) => { if (eng.key === key) { eng.progress = p; renderModelChip(); updateModelProgress(); } });
    if (eng.key !== key) { await e.dispose(); throw new Error('Model değişti'); }
    eng.engine = e;
    return e;
  })();
  eng.loading = loading;
  renderModelChip();
  try {
    return await loading;
  } catch (err) {
    if (eng.key === key) eng.error = err;
    throw err;
  } finally {
    if (eng.loading === loading) eng.loading = null;
    renderModelChip();
    updateModelProgress();
  }
}

async function rebuildIndex() {
  const key = variantOf();
  const recs = await db.getAllBy('embeddings', 'model', key);
  const valid = new Set(products.map((p) => p.id));
  index.model = key;
  index.items = recs.filter((r) => valid.has(r.productId)).map((r) => ({ productId: r.productId, photoId: r.photoId, vec: r.vec }));
}

// Parmak izi çıkarılmamış fotoğrafları arka planda işler.
let jobPromise = null;
function scheduleEmbedding() {
  if (!jobPromise) jobPromise = runEmbeddingJob().finally(() => { jobPromise = null; });
  return jobPromise;
}

async function runEmbeddingJob() {
  job.running = true;
  try {
    for (;;) {
      if (cmp.running) return;
      const key = settings.model;
      const enh = settings.enhance;
      const vkey = variantOf(key, enh);
      const photoKeys = await db.getAllKeys('photos');
      const have = new Set((await db.getAllKeysBy('embeddings', 'model', vkey)).map((k) => k[1]));
      const todo = photoKeys.filter((id) => !have.has(id));
      if (!todo.length) return;
      const engine = await ensureEngine(key);
      job.done = 0;
      job.total = todo.length;
      renderModelChip();
      for (const photoId of todo) {
        if (variantOf() !== vkey || cmp.running) break;
        const photo = await db.get('photos', photoId);
        if (!photo) { job.done++; continue; }
        const c = await blobToCanvas(photo.blob);
        const vec = await exclusive(() => engine.embed(prep(c, enh)));
        if (!(await db.get('photos', photoId))) { job.done++; continue; }
        await db.put('embeddings', { model: vkey, photoId, productId: photo.productId, vec });
        if (index.model === vkey) index.items.push({ productId: photo.productId, photoId, vec });
        job.done++;
        renderModelChip();
        updateModelProgress();
      }
      if (variantOf() === vkey && !cmp.running) return;
    }
  } catch (e) {
    console.error(e);
    toast('Fotoğraflar işlenemedi: ' + e.message, 'err', 6000);
  } finally {
    job.running = false;
    job.total = 0;
    job.done = 0;
    renderModelChip();
    updateModelProgress();
    renderStart();
  }
}

async function isModelCached(key) {
  const cfg = MODELS[key];
  try {
    if (cfg.kind === 'mediapipe') return !!(await (await caches.open('terazi-models-v1')).match(cfg.url));
    const keys = await (await caches.open('transformers-cache')).keys();
    return keys.some((r) => r.url.includes('/' + cfg.id + '/') && /\.onnx/.test(r.url));
  } catch {
    return false;
  }
}

function startModel() {
  ensureEngine(settings.model)
    .then(() => scheduleEmbedding())
    .catch((e) => { if (e.message !== 'Model değişti') toast('Model açılamadı: ' + e.message, 'err', 7000); });
}

async function maybeStartModel() {
  const cached = await isModelCached(settings.model);
  const c = navigator.connection;
  const metered = c && (c.type === 'cellular' || c.saveData);
  if (!cached && metered) {
    needsDownloadOk = true;
    renderStart();
    return;
  }
  startModel();
}
let needsDownloadOk = false;

function engineStateText() {
  const name = MODELS[settings.model].name;
  if (eng.engine && eng.key === settings.model) return `${name} hazır · ${eng.engine.device} · ${eng.engine.dtype}`;
  if (eng.loading) {
    const p = eng.progress;
    return p?.total ? `${name} indiriliyor: ${(p.loaded / 1048576).toFixed(0)} / ${(p.total / 1048576).toFixed(0)} MB` : `${name} hazırlanıyor…`;
  }
  if (eng.error) return `${name} açılamadı: ${eng.error.message}`;
  return `${name} henüz yüklenmedi`;
}

function renderModelChip() {
  const chip = $('#chipModel');
  const name = MODELS[settings.model].name + (settings.enhance ? ' +buğu' : '');
  chip.classList.remove('ok', 'bad');
  let text;
  if (eng.engine && eng.key === settings.model) { text = `${name} · hazır`; chip.classList.add('ok'); }
  else if (eng.loading) { const p = eng.progress; text = p?.total ? `${name} · %${Math.floor((p.loaded / p.total) * 100)}` : `${name} · yükleniyor`; }
  else if (eng.error) { text = `${name} · hata`; chip.classList.add('bad'); }
  else text = name;
  if (job.total) text += ` · ${job.done}/${job.total} foto`;
  chip.textContent = text;
}

function updateModelProgress() {
  const st = $('#engState');
  if (st) st.textContent = engineStateText();
  const bar = $('#engProg');
  if (bar) {
    const p = eng.progress;
    let w = 0;
    if (eng.loading && p?.total) w = (p.loaded / p.total) * 100;
    else if (job.total) w = (job.done / job.total) * 100;
    else if (eng.engine) w = 100;
    bar.style.setProperty('--w', w.toFixed(1) + '%');
  }
  const ed = $('#embDone');
  if (ed) ed.textContent = index.model === variantOf() ? index.items.length : 0;
}

async function setModel(key) {
  if (!MODELS[key] || key === settings.model) return;
  settings.model = key;
  await saveSettings();
  await rebuildIndex();
  renderModelChip();
  startModel();
}

async function setEnhance(on) {
  if (settings.enhance === on) return;
  settings.enhance = on;
  await saveSettings();
  await rebuildIndex();
  updateModelProgress();
  scheduleEmbedding().catch(() => {});
}

// ---------- Satış ekranı ----------
const HINT_IDLE = 'Ürünü tepsiye koyun';
const det = { phase: 'idle', stable: 0, empty: 0, prev: null, recRef: null };
const recCanvas = document.createElement('canvas');
let lastResults = [];

const setHint = (t) => { $('#hint').textContent = t; };
const panelsOpen = () => !$('#admin').hidden || !$('#teach').hidden;

function thresholds() {
  const s = settings.sensitivity;
  const on = 40 - s * 0.34;
  return { on, off: on * 0.55, stable: 3 + (100 - s) * 0.03 };
}

function detTick() {
  if (panelsOpen() || !settings.autoDetect || !emptyRef || det.phase === 'recognizing') return;
  const g = sampleGray();
  if (!g) return;
  const T = thresholds();
  const dEmpty = meanAbs(g, emptyRef);
  const dPrev = det.prev ? meanAbs(g, det.prev) : 99;
  det.prev = g;
  if (det.phase === 'idle') {
    if (dEmpty > T.on) { det.phase = 'settling'; det.stable = 0; setHint('Bekleyin…'); }
    else if (dEmpty < T.off * 0.6) { for (let i = 0; i < 1024; i++) emptyRef[i] = emptyRef[i] * 0.97 + g[i] * 0.03; }
  } else if (det.phase === 'settling') {
    if (dEmpty < T.off) { det.phase = 'idle'; setHint(HINT_IDLE); return; }
    det.stable = dPrev < T.stable ? det.stable + 1 : 0;
    if (det.stable >= 3) recognize('auto');
  } else if (det.phase === 'shown' || det.phase === 'sent') {
    if (dEmpty < T.off) {
      if (++det.empty >= 3) clearSale();
    } else {
      det.empty = 0;
      if (det.recRef && meanAbs(g, det.recRef) > T.on * 0.8) { det.phase = 'settling'; det.stable = 0; setHint('Bekleyin…'); }
    }
  }
}
setInterval(detTick, 200);

function clearSale() {
  det.phase = 'idle';
  $('#testPrev').hidden = true;
  det.empty = 0;
  det.recRef = null;
  lastResults = [];
  $('#sugg').innerHTML = '';
  setHint(emptyRef || !settings.autoDetect ? HINT_IDLE : 'Ürünü tepsiye koyup "Tanı"ya basın');
}

async function recognize(source = 'manual', fromCanvas = null) {
  if (!products.length) { setHint('Henüz ürün yok'); return; }
  if (!index.items.length) {
    setHint(job.total ? 'Fotoğraflar işleniyor, biraz bekleyin' : 'Önce ürünlerin fotoğraflarını çekin');
    if (source === 'auto') det.phase = 'idle';
    return;
  }
  const engine = eng.key === settings.model ? eng.engine : null;
  if (!engine) {
    setHint('Model hazırlanıyor…');
    if (source === 'auto') det.phase = 'settling';
    if (!eng.loading && !needsDownloadOk) startModel();
    return;
  }
  det.phase = 'recognizing';
  setHint('Tanınıyor…');
  try {
    const c = fromCanvas || grabSquare(recCanvas);
    if (!c) throw new Error('Kamera görüntüsü yok');
    det.recRef = fromCanvas ? null : sampleGray();
    if (!fromCanvas) $('#testPrev').hidden = true;
    const enh = settings.enhance;
    const vec = await exclusive(() => engine.embed(prep(c, enh)));
    lastResults = rankProducts(vec, index.items).slice(0, settings.topN);
    renderSuggestions();
    det.phase = fromCanvas ? 'test' : 'shown'; // test sonucunu otomatik algılama silmesin
    det.empty = 0;
    const top = lastResults[0] && productById(lastResults[0].productId);
    const pct = lastResults[0] ? pctOf(lastResults[0].score) : 0;
    if (!lastResults.length) setHint('Eşleşen ürün yok, listeden seçin');
    else if (pct < settings.minScore) setHint(`Emin değil: en iyi tahmin %${pct} (eşik %${settings.minScore}). Doğru ürünü seçin ya da listeden bulun`);
    else if (!r4.connected && top) setHint(`Tahmin: ${top.name} · PLU ${top.plu} · güven %${pct} (eşik %${settings.minScore})`);
    else setHint(`Ürününüzü seçin · güven %${pct}`);
  } catch (e) {
    console.error(e);
    det.phase = 'idle';
    setHint('Tanıma hatası: ' + e.message);
  }
}

// Benzerlik skorunu (kosinüs, 0–1) yüzdeye çevirir.
const pctOf = (score) => Math.max(0, Math.min(100, Math.round(score * 100)));

function renderSuggestions(sentId = null) {
  $('#sugg').innerHTML = lastResults.map((r, i) => {
    const p = productById(r.productId);
    if (!p) return '';
    const pct = pctOf(r.score);
    const low = pct < settings.minScore;
    return `<button type="button" class="sug${i === 0 && !low ? ' first' : ''}${low ? ' low' : ''}${sentId === p.id ? ' sent' : ''}" data-pid="${p.id}">${thumbHTML(p)}<span class="nm">${esc(p.name)}</span><span class="plu">${esc(pluText(p))} · <b class="pct">%${pct}</b></span><i class="bar" style="--w:${Math.max(4, pct)}%"></i></button>`;
  }).join('');
}

function pluSequence(plu) {
  const digits = cleanPLU(plu);
  const padded = settings.pluDigits > 0 ? digits.padStart(settings.pluDigits, '0') : digits;
  return `${settings.digitMode}${padded} ${settings.afterPlu}`.trim();
}

// Hızlı tuş: terazi PC klavyesinden gelen harfleri hızlı tuş olarak okuyor (A = 1. hızlı tuş … Z = 26.).
// Ürüne hızlı tuş numarası verilmişse PLU numarası yerine o harf gönderilir; PLU tuşu gerekmez.
const speedLetter = (n) => (n >= 1 && n <= 26 ? String.fromCharCode(64 + n) : '');
const pluText = (p) => `PLU ${p.plu}${p.speedKey ? ` · Hızlı tuş ${p.speedKey} (${speedLetter(p.speedKey)})` : ''}`;
const productCommand = (p) => (p.speedKey ? `K${speedLetter(p.speedKey)}` : pluSequence(p.plu));
const sendProduct = (p) => sendPLU(p.plu, `${p.name} (${pluText(p)})`, productCommand(p));

async function sendPLU(plu, label, cmd = null) {
  if (!r4.connected) {
    // Deneme modu: R4 yokken seçimi sadece gösterir, teraziye bir şey göndermez.
    toast(`Seçildi: ${label} (deneme, R4 bağlı değil)`, 'info', 3500);
    $('#last').textContent = `Seçilen (gönderilmedi): ${label} · ${nowTime()}`;
    if (det.phase !== 'test') det.phase = 'sent';
    return true;
  }
  try {
    const reply = await r4.send(cmd || pluSequence(plu));
    if (reply.startsWith('ERR')) throw new Error(reply);
    if (reply === 'YANIT YOK') toast(`${label} gönderildi ama R4 onay vermedi`, 'err', 4000);
    else toast(`${label} teraziye gönderildi`);
    $('#last').textContent = `Son gönderilen: ${label} · ${nowTime()}`;
    if (det.phase !== 'test') det.phase = 'sent';
    return true;
  } catch (e) {
    toast('Gönderilemedi: ' + e.message, 'err', 5000);
    return false;
  }
}

$('#sugg').addEventListener('click', async (e) => {
  const b = e.target.closest('.sug');
  if (!b) return;
  const p = productById(Number(b.dataset.pid));
  if (!p) return;
  if (await sendProduct(p)) renderSuggestions(p.id);
});

$('#btnRecognize').onclick = () => recognize('manual');
$('#btnList').onclick = () => openListModal();

// Test: kamera yerine galeriden seçilen fotoğrafla tanıma
const testCanvas = document.createElement('canvas');
let testUrl = null;
$('#testPrev').onclick = () => { $('#testPrev').hidden = true; clearSale(); };
$('#btnFromPhoto').onclick = () => $('#testImg').click();
$('#testImg').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    await fileToSquare(f, testCanvas);
    if (testUrl) URL.revokeObjectURL(testUrl);
    testUrl = URL.createObjectURL(f);
    const pv = $('#testPrev');
    $('img', pv).src = testUrl;
    pv.hidden = false;
    await recognize('test', testCanvas);
  } catch (err) {
    toast('Fotoğraf açılamadı: ' + err.message, 'err');
  }
};

function openListModal() {
  return openModal(`<h2>Ürün seçin</h2>
    <input type="search" id="q" placeholder="Ürün adı ya da PLU" autocomplete="off">
    <div class="mlist" id="ml"></div>
    <h3>Numarayla gönder</h3>
    <div class="row"><input type="text" inputmode="numeric" id="pluIn" placeholder="PLU numarası" style="flex:1"><button class="btn" id="pluGo" type="button">Gönder</button></div>
    <div class="mrow"><button class="btn ghost" type="button" data-close>Kapat</button></div>`, {
    onMount: (box, close) => {
      const draw = () => {
        const q = trLower($('#q', box).value);
        const list = products.filter((p) => !q || trLower(p.name).includes(q) || String(p.plu).includes(q));
        $('#ml', box).innerHTML = list.map((p) => `<button type="button" data-pid="${p.id}"><span>${esc(p.name)}</span><span class="muted">${esc(pluText(p))}</span></button>`).join('') || '<p class="muted">Ürün bulunamadı</p>';
      };
      $('#q', box).addEventListener('input', draw);
      draw();
      $('#ml', box).addEventListener('click', async (e) => {
        const b = e.target.closest('[data-pid]');
        const p = b && productById(Number(b.dataset.pid));
        if (!p) return;
        close();
        await sendProduct(p);
      });
      $('#pluGo', box).onclick = async () => {
        const v = cleanPLU($('#pluIn', box).value);
        if (!v) return;
        close();
        await sendPLU(v, `PLU ${v}`);
      };
      $('[data-close]', box).onclick = () => close();
    },
  });
}

function renderStart() {
  const box = $('#startBox');
  if (!box) return;
  const steps = [];
  if (needsDownloadOk) {
    box.innerHTML = `<div class="start"><b>Model indirilecek</b><p>${esc(MODELS[settings.model].name)} yaklaşık birkaç yüz MB olabilir. Mobil veri kullanıyorsunuz; Wi-Fi önerilir.</p><button class="btn" id="dlNow" type="button">Şimdi indir</button></div>`;
    $('#dlNow').onclick = () => { needsDownloadOk = false; renderStart(); startModel(); };
    return;
  }
  if (!products.length) steps.push('Yönetim → Ürünler\'den ürünlerinizi ekleyin (adı ve PLU numarası).');
  if (products.length && totalPhotos() < products.length * 5) steps.push('Her ürünün tepside 15–20 fotoğrafını çekin.');
  if (!emptyRef) steps.push('Yönetim → Ayarlar\'dan tepsi alanını ayarlayıp "Boş tepsiyi kaydet"e basın.');
  if (!r4.connected) steps.push('Üstteki "R4" düğmesiyle teraziye bağlanın.');
  box.innerHTML = steps.length ? `<div class="start"><b>Başlarken</b><ol>${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div>` : '';
}

// ---------- R4 (Bluetooth) ----------
const r4 = new R4Link();
const r4Log = [];

function renderR4Chip() {
  const chip = $('#chipR4');
  chip.classList.toggle('ok', r4.connected);
  chip.classList.toggle('bad', !r4.connected);
  chip.textContent = r4.connected ? 'R4 bağlı' : 'R4\'e bağlan';
}

function r4StateText() {
  if (!r4.supported) return 'Bluetooth desteklenmiyor';
  return r4.connected ? `Bağlı: ${r4.name}` : 'Bağlı değil';
}

r4.addEventListener('status', () => {
  renderR4Chip();
  renderStart();
  const s = $('#r4State');
  if (s) s.textContent = r4StateText();
});
r4.addEventListener('line', (e) => {
  r4Log.push(`${nowTime()} ${e.detail.line}`);
  if (r4Log.length > 60) r4Log.shift();
  const log = $('#r4Log');
  if (log) { log.textContent = r4Log.join('\n'); log.scrollTop = log.scrollHeight; }
});

async function connectR4() {
  try {
    await r4.choose();
    toast('R4 bağlandı');
  } catch (e) {
    if (e.name !== 'NotFoundError') toast('Bağlanılamadı: ' + e.message, 'err', 5000);
  }
}

$('#chipR4').onclick = () => { if (r4.connected) openAdmin('r4'); else connectR4(); };
$('#chipModel').onclick = () => openAdmin('model');

// ---------- Yönetim paneli ----------
let currentTab = 'products';
const pane = $('#pane');

async function openAdmin(tab = 'products') {
  if (settings.pin && !(await pinDialog())) return;
  $('#admin').hidden = false;
  showTab(tab);
}

$('#btnAdmin').onclick = () => openAdmin(currentTab);
$('#btnCloseAdmin').onclick = () => { $('#admin').hidden = true; pane.innerHTML = ''; clearSale(); };
$('#tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); };

function showTab(tab) {
  currentTab = tab;
  $('#admin').scrollTop = 0;
  $$('#tabs [data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  ({ products: renderProductsPane, model: renderModelPane, r4: renderR4Pane, settings: renderSettingsPane, backup: renderBackupPane })[tab]();
}

// --- Ürünler sekmesi ---
function renderProductsPane() {
  pane.innerHTML = `
    <div class="row"><button class="btn" id="addP" type="button">Ürün ekle</button><button class="btn ghost" id="bulkP" type="button">Toplu ekle</button></div>
    <p class="muted">${products.length} ürün · ${totalPhotos()} fotoğraf. Her ürüne 15–20 fotoğraf çekin; 10'dan az fotoğrafı olanlar kırmızı görünür.</p>
    <ul class="plist">${products.map((p) => {
      const n = counts.get(p.id) || 0;
      return `<li><button type="button" data-open="${p.id}">${thumbHTML(p)}<span><span class="nm">${esc(p.name)}</span><br><span class="muted">${esc(pluText(p))}</span></span><span class="cnt${n < 10 ? ' low' : ''}">${n} foto</span></button></li>`;
    }).join('')}</ul>
    ${products.length ? '' : '<p class="muted">Henüz ürün yok. "Ürün ekle" ile başlayın ya da "Toplu ekle" ile listenizi yapıştırın.</p>'}`;
  $('#addP').onclick = addProductDialog;
  $('#bulkP').onclick = bulkAddDialog;
  $('.plist', pane).onclick = (e) => { const b = e.target.closest('[data-open]'); if (b) openTeach(Number(b.dataset.open)); };
}

async function addProductDialog() {
  const r = await formDialog('Ürün ekle', [
    { name: 'name', label: 'Ürün adı', placeholder: 'ör. Domates' },
    { name: 'plu', label: 'Terazideki PLU numarası', placeholder: 'ör. 12', numeric: true },
  ], 'Ekle');
  if (!r) return;
  try {
    const plu = cleanPLU(r.plu);
    if (products.some((p) => p.plu === plu) && !(await confirmDialog(`PLU ${plu} başka bir üründe de var. Yine de eklensin mi?`, 'Ekle'))) return;
    const id = await addProduct(r.name, r.plu);
    await refreshProducts();
    renderProductsPane();
    openTeach(id);
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function bulkAddDialog() {
  const r = await formDialog('Toplu ekle', [
    { name: 'text', type: 'textarea', label: 'Her satıra bir ürün: PLU ve ad', placeholder: '12 Domates\n13 Salatalık\n27;Muz' },
  ], 'Ekle');
  if (!r) return;
  let added = 0, skipped = 0;
  const existing = new Set(products.map((p) => p.plu));
  for (const raw of r.text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let m = line.match(/^(\d{1,6})\s*[;,\t\- ]\s*(.+)$/);
    let plu, name;
    if (m) { plu = m[1]; name = m[2]; }
    else if ((m = line.match(/^(.+?)\s*[;,\t\- ]\s*(\d{1,6})$/))) { name = m[1]; plu = m[2]; }
    else { skipped++; continue; }
    plu = cleanPLU(plu);
    if (existing.has(plu)) { skipped++; continue; }
    try { await addProduct(name, plu); existing.add(plu); added++; } catch { skipped++; }
  }
  await refreshProducts();
  renderProductsPane();
  toast(`${added} ürün eklendi${skipped ? `, ${skipped} satır atlandı` : ''}`);
}

// --- Ürün ayrıntısı ve öğretme ---
let teachId = null;
let teachUrls = [];
let capturing = false;
let burstTimer = null;
const shotCanvas = document.createElement('canvas');

async function openTeach(id) {
  teachId = id;
  $('#teach').hidden = false;
  await renderTeach();
}

$('#btnCloseTeach').onclick = async () => {
  stopBurst();
  $('#teach').hidden = true;
  $('#teachPane').innerHTML = '';
  teachUrls.forEach((u) => URL.revokeObjectURL(u));
  teachUrls = [];
  await refreshProducts();
  if (!$('#admin').hidden && currentTab === 'products') renderProductsPane();
};

async function renderTeach() {
  const p = productById(teachId);
  if (!p) { $('#teach').hidden = true; return; }
  $('#teachTitle').textContent = p.name;
  const photos = await db.getAllBy('photos', 'productId', teachId);
  teachUrls.forEach((u) => URL.revokeObjectURL(u));
  teachUrls = [];
  const tp = $('#teachPane');
  tp.innerHTML = `
    <p><span class="pill">${esc(pluText(p))}</span> <span class="muted" id="phCount">${photos.length} fotoğraf</span></p>
    <div class="vwrap teachcam"><video playsinline muted autoplay></video><div class="roi"></div></div>
    <p class="muted">Ürünü tepsiye koyun. Farklı açılardan, az ve çok miktarda, poşetli ve poşetsiz 15–20 fotoğraf çekin. Seri çekimde düğmeyi basılı tutup ürünü yavaşça çevirin.</p>
    <div class="row"><button class="btn" id="shot" type="button">Fotoğraf çek</button><button class="btn ghost hold" id="burst" type="button">Basılı tut: seri çek</button></div>
    <div class="row" style="margin-top:8px"><button class="btn ghost" id="pickImg" type="button">Galeriden fotoğraf yükle</button><input type="file" id="fileImg" accept="image/*" multiple hidden></div>
    <p class="muted">Galeriden yüklerken ürünün fotoğrafın büyük kısmını kapladığı, tepsideki görünüme benzeyen fotoğrafları seçin. Birden çok fotoğraf seçebilirsiniz.</p>
    <div class="grid3" id="grid"></div>
    <p class="muted">Silmek için fotoğrafa dokunun.</p>
    <h3>Ürün bilgisi</h3>
    <div class="row"><button class="btn ghost" id="editP" type="button">Adı / PLU'yu düzenle</button><button class="btn danger" id="delP" type="button">Ürünü sil</button></div>`;
  const v = $('video', tp);
  attachStream(v);
  if (video.videoWidth) $('.vwrap', tp).style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  renderRois();
  const grid = $('#grid', tp);
  for (const ph of photos.reverse()) appendGridItem(grid, ph.id, ph.blob, false);
  $('#shot', tp).onclick = () => capturePhoto();
  const fileIn = $('#fileImg', tp);
  $('#pickImg', tp).onclick = () => fileIn.click();
  fileIn.onchange = async () => {
    const files = [...fileIn.files];
    fileIn.value = '';
    if (files.length) await importImages(files);
  };
  const burst = $('#burst', tp);
  burst.addEventListener('pointerdown', (e) => { e.preventDefault(); burst.setPointerCapture?.(e.pointerId); startBurst(burst); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) burst.addEventListener(ev, stopBurst);
  burst.addEventListener('contextmenu', (e) => e.preventDefault());
  grid.onclick = async (e) => {
    const b = e.target.closest('[data-ph]');
    if (!b) return;
    if (!(await confirmDialog('Bu fotoğraf silinsin mi?', 'Sil', true))) return;
    const id = Number(b.dataset.ph);
    await db.deletePhoto(id);
    index.items = index.items.filter((it) => it.photoId !== id);
    b.remove();
    counts.set(teachId, Math.max(0, (counts.get(teachId) || 1) - 1));
    $('#phCount').textContent = `${counts.get(teachId)} fotoğraf`;
  };
  $('#editP', tp).onclick = editProductDialog;
  $('#delP', tp).onclick = deleteProduct;
}

function appendGridItem(grid, id, blob, atStart = true) {
  const url = URL.createObjectURL(blob);
  teachUrls.push(url);
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.ph = id;
  b.setAttribute('aria-label', 'Fotoğrafı sil');
  b.innerHTML = `<img src="${url}" alt="">`;
  if (atStart) grid.prepend(b); else grid.append(b);
}

// Kaydedilen fotoğrafı ızgaraya ve sayaçlara ekler, parmak izi çıkarmayı başlatır.
async function storePhoto(blob) {
  const id = await db.add('photos', { productId: teachId, blob, createdAt: Date.now() });
  counts.set(teachId, (counts.get(teachId) || 0) + 1);
  if (!thumbs.has(teachId)) thumbs.set(teachId, URL.createObjectURL(blob));
  const grid = $('#grid');
  if (grid) appendGridItem(grid, id, blob);
  const pc = $('#phCount');
  if (pc) pc.textContent = `${counts.get(teachId)} fotoğraf`;
  scheduleEmbedding();
}

// Bir resim dosyasını kameradakiyle aynı biçime (kare, kenarlar gri) çizer.
async function fileToSquare(file, canvas) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  canvas.width = canvas.height = SQ;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#7f7f7f';
  ctx.fillRect(0, 0, SQ, SQ);
  const sc = Math.min(SQ / bmp.width, SQ / bmp.height);
  const dw = bmp.width * sc, dh = bmp.height * sc;
  ctx.drawImage(bmp, (SQ - dw) / 2, (SQ - dh) / 2, dw, dh);
  bmp.close?.();
  return canvas;
}

// Galeriden seçilen fotoğrafları kameradakiyle aynı biçime (kare, kenarlar gri) çevirip kaydeder.
async function importImages(files) {
  const pid = teachId;
  let ok = 0, bad = 0;
  const c = document.createElement('canvas');
  for (let i = 0; i < files.length; i++) {
    if (teachId !== pid) break;
    toast(`Yükleniyor: ${i + 1} / ${files.length}`, 'info', 10000);
    try {
      await fileToSquare(files[i], c);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      await storePhoto(blob);
      ok++;
    } catch (e) {
      console.warn(e);
      bad++;
    }
  }
  toast(`${ok} fotoğraf eklendi${bad ? `, ${bad} tanesi açılamadı` : ''}`, bad ? 'err' : 'info', 4000);
}

async function capturePhoto() {
  if (capturing) return;
  capturing = true;
  try {
    const c = grabSquare(shotCanvas);
    if (!c) { toast('Kamera hazır değil', 'err'); return; }
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    await storePhoto(blob);
    navigator.vibrate?.(30);
  } catch (e) {
    toast('Fotoğraf kaydedilemedi: ' + e.message, 'err');
  } finally {
    capturing = false;
  }
}

function startBurst(btn) {
  stopBurst();
  btn.classList.add('on');
  capturePhoto();
  burstTimer = setInterval(capturePhoto, 400);
}

function stopBurst() {
  clearInterval(burstTimer);
  burstTimer = null;
  $('#burst')?.classList.remove('on');
}

async function editProductDialog() {
  const p = productById(teachId);
  const r = await formDialog('Ürünü düzenle', [
    { name: 'name', label: 'Ürün adı', value: p.name },
    { name: 'plu', label: 'PLU numarası', value: p.plu, numeric: true },
    { name: 'speedKey', label: 'Hızlı tuş no (1–26). Boş: PLU numarasıyla gönderilir', value: p.speedKey ? String(p.speedKey) : '', numeric: true, placeholder: 'Boş bırakılabilir' },
  ]);
  if (!r) return;
  const plu = cleanPLU(r.plu);
  if (!r.name || !plu || plu.length > 6) { toast('Ad boş olamaz, PLU 1–6 haneli olmalı', 'err'); return; }
  const sk = r.speedKey ? Number(cleanPLU(r.speedKey)) : 0;
  if (r.speedKey && !(sk >= 1 && sk <= 26)) { toast('Hızlı tuş 1 ile 26 arasında olmalı', 'err'); return; }
  await db.put('products', { ...p, name: r.name, plu, speedKey: sk || undefined });
  await refreshProducts();
  renderTeach();
}

async function deleteProduct() {
  const p = productById(teachId);
  if (!(await confirmDialog(`"${p.name}" ve bütün fotoğrafları silinsin mi?`, 'Sil', true))) return;
  await db.deleteProduct(teachId);
  index.items = index.items.filter((it) => it.productId !== teachId);
  $('#btnCloseTeach').click();
}

// --- Model sekmesi ---
async function renderModelPane() {
  const g = await gpuInfo();
  if (currentTab !== 'model' || $('#admin').hidden) return;
  const cur = settings.model;
  pane.innerHTML = `
    <div class="card on">
      <h4>Satışta kullanılan: ${esc(MODELS[cur].name)}</h4>
      <p class="muted" id="engState">${esc(engineStateText())}</p>
      <div class="prog"><i id="engProg"></i></div>
      <p class="muted">Parmak izi hazır fotoğraf: <b id="embDone">0</b> / ${totalPhotos()}</p>
      <p class="muted">Ekran kartı hızlandırması (WebGPU): ${g.ok ? (g.f16 ? 'var, fp16 destekli' : 'var') : 'yok, işlemci kullanılacak'}</p>
      ${eng.error ? '<button class="btn small" id="retry" type="button">Yeniden dene</button>' : ''}
    </div>
    <h3>Poşet buğusu</h3>
    <label class="switch"><span>Buğu düzeltme (satışta kullan)</span><input type="checkbox" id="enhOn" ${settings.enhance ? 'checked' : ''}></label>
    <p class="muted">Poşetin gri örtüsünü kaldırıp rengi canlandırır. Öğretme ve tanıma görüntüsüne aynı işlem uygulanır; orijinal fotoğraflar değişmez. Açıp kapatınca parmak izleri bir kez yeniden çıkarılır.</p>
    <h3>Modeller</h3>
    ${Object.entries(MODELS).map(([k, m]) => `<div class="card${k === cur ? ' on' : ''}">
      <h4>${esc(m.name)} <span class="muted">· ${esc(m.params)} parametre</span></h4>
      <p class="muted">${esc(m.note)} · indirme yaklaşık <span data-size="${k}">…</span> MB</p>
      ${k === cur ? '<span class="pill">Kullanılıyor</span>' : `<button class="btn small" type="button" data-use="${k}">Bunu kullan</button>`}
    </div>`).join('')}
    <h3>Modelleri karşılaştır</h3>
    <p class="muted">Seçilen modeller sizin çektiğiniz fotoğraflarla sınanır: her fotoğraf diğerleriyle karşılaştırılır ve model doğru ürünü buldu mu diye sayılır. En az 2 üründe 2'şer fotoğraf gerekir. Modeller sırayla indirileceği için Wi-Fi'de yapın.</p>
    ${Object.entries(MODELS).map(([k, m]) => `<label class="switch"><span>${esc(m.name)}${m.heavy ? ' <span class="muted">(çok büyük)</span>' : ''}</span><input type="checkbox" data-cmp="${k}" ${settings.compareKeys.includes(k) ? 'checked' : ''}></label>`).join('')}
    <label class="switch"><span>Her modeli buğu düzeltmeyle de dene</span><input type="checkbox" id="cmpEnh" ${settings.compareEnhance ? 'checked' : ''}></label>
    <label class="f" for="perP">Ürün başına kullanılacak en fazla fotoğraf</label>
    <select id="perP">${[4, 6, 8, 12, 20].map((n) => `<option value="${n}" ${n === settings.comparePerProduct ? 'selected' : ''}>${n}</option>`).join('')}</select>
    <div class="row" style="margin-top:12px"><button class="btn" id="cmpGo" type="button" ${cmp.running ? 'disabled' : ''}>Karşılaştırmayı başlat</button></div>
    <div id="cmpOut"></div>`;
  updateModelProgress();
  renderCompare();
  for (const el of $$('[data-size]', pane)) expectedSizeMB(el.dataset.size).then((mb) => { el.textContent = mb; });
  $('#retry', pane)?.addEventListener('click', () => { eng.error = null; startModel(); renderModelPane(); });
  for (const b of $$('[data-use]', pane)) {
    b.onclick = async () => {
      if (cmp.running) return toast('Karşılaştırma bitince değiştirin', 'err');
      await setModel(b.dataset.use);
      renderModelPane();
    };
  }
  for (const c of $$('[data-cmp]', pane)) {
    c.onchange = () => {
      settings.compareKeys = $$('[data-cmp]', pane).filter((x) => x.checked).map((x) => x.dataset.cmp);
      saveSettings();
    };
  }
  $('#enhOn', pane).onchange = async (e) => {
    if (cmp.running) { e.target.checked = settings.enhance; return toast('Karşılaştırma bitince değiştirin', 'err'); }
    await setEnhance(e.target.checked);
    renderModelPane();
  };
  $('#cmpEnh', pane).onchange = (e) => { settings.compareEnhance = e.target.checked; saveSettings(); };
  $('#perP', pane).onchange = (e) => { settings.comparePerProduct = Number(e.target.value); saveSettings(); };
  $('#cmpGo', pane).onclick = runComparison;
}

function renderCompare() {
  const out = $('#cmpOut');
  if (!out) return;
  let html = '';
  if (cmp.running || cmp.status) html += `<p class="muted">${esc(cmp.status)}</p>${cmp.running ? `<div class="prog"><i style="--w:${(cmp.progress * 100).toFixed(1)}%"></i></div>` : ''}`;
  if (cmp.results.length) {
    const best = [...cmp.results].filter((r) => !r.error).sort((a, b) => b.top1 - a.top1 || b.margin - a.margin || a.ms - b.ms)[0];
    html += `<div class="scroll"><table><thead><tr><th>Model</th><th class="n">İlk tahmin doğru</th><th class="n">İlk 3'te</th><th class="n">Ayrım</th><th class="n">Foto başına</th><th></th></tr></thead><tbody>
      ${cmp.results.map((r) => r.error
        ? `<tr><td>${esc(MODELS[r.key].name)}</td><td colspan="5" class="muted">Hata: ${esc(r.error)}</td></tr>`
        : `<tr class="${r === best ? 'best' : ''}"><td>${esc(variantName(r.key, r.enh))}<br><span class="muted">${esc(r.device)}</span></td><td class="n">%${(r.top1 * 100).toFixed(1)}</td><td class="n">%${(r.top3 * 100).toFixed(1)}</td><td class="n">${r.margin >= 0 ? '+' : ''}${r.margin.toFixed(1)}</td><td class="n">${Math.round(r.ms)} ms</td><td>${r.key === settings.model && !!r.enh === !!settings.enhance ? '<span class="pill">Kullanılıyor</span>' : `<button class="btn small" type="button" data-usecmp="${r.key}" data-enh="${r.enh ? 1 : 0}">Kullan</button>`}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="muted">${best?.nEval || 0} fotoğraf ve ${best?.products || 0} ürünle ölçüldü. Aynı seri çekimden gelen fotoğraflar birbirine karşı sayılmadı.</p>
      <p class="muted"><b>Ayrım</b>: doğru ürünün puanı ile en yakın yanlış ürünün puanı arasındaki ortalama fark. Büyük olan daha güvenilir ayırıyor demektir; ilk tahmin oranları eşitse buna bakın.</p>`;
  }
  out.innerHTML = html;
  for (const b of $$('[data-usecmp]', out)) b.onclick = async () => { await setModel(b.dataset.usecmp); await setEnhance(b.dataset.enh === '1'); renderModelPane(); };
}

function samplePhotos(photosByProduct, perProduct) {
  const picked = [];
  for (const [productId, list] of photosByProduct) {
    if (list.length < 2) continue;
    const step = list.length / Math.min(perProduct, list.length);
    for (let i = 0; i < Math.min(perProduct, list.length); i++) {
      const ph = list[Math.floor(i * step)];
      picked.push({ productId, photoId: ph.id, t: ph.createdAt || 0 });
    }
  }
  return picked;
}

// Aynı seri çekimden (birkaç saniye içinde) gelen fotoğraflar neredeyse aynıdır;
// sınamada bunları dışarıda bırakmazsak sonuç gerçekte olduğundan iyi görünür.
const BURST_MS = 15000;

async function runComparison() {
  const keys = settings.compareKeys.filter((k) => MODELS[k]);
  if (!keys.length) return toast('En az bir model seçin', 'err');
  if (eng.loading) return toast('Satıştaki model hâlâ yükleniyor; bitince tekrar deneyin', 'err', 4500);
  const byProduct = new Map();
  for (const p of products) {
    const list = (await db.getAllBy('photos', 'productId', p.id)).map((ph) => ({ id: ph.id, createdAt: ph.createdAt }));
    byProduct.set(p.id, list);
  }
  const sample = samplePhotos(byProduct, settings.comparePerProduct);
  const productCount = new Set(sample.map((s) => s.productId)).size;
  if (productCount < 2) return toast('En az 2 üründe en az 2\'şer fotoğraf gerekiyor', 'err', 4500);
  cmp.running = true;
  cmp.results = [];
  cmp.status = 'Hazırlanıyor…';
  cmp.progress = 0;
  renderModelPane();
  await jobPromise?.catch(() => {});
  // Bellek yetsin diye satıştaki modeli geçici olarak kapat.
  if (eng.engine) { const old = eng.engine; eng.engine = null; eng.key = null; await exclusive(() => old.dispose()); renderModelChip(); }
  const variants = settings.compareEnhance ? [false, true] : [false];
  const total = keys.length * variants.length;
  let step = 0;
  for (const key of keys) {
    const name = MODELS[key].name;
    let engine = null;
    try {
      cmp.status = `${name} indiriliyor / açılıyor…`;
      renderCompare();
      engine = await createEngine(key, (p) => { if (p.total) { cmp.status = `${name} indiriliyor: ${(p.loaded / 1048576).toFixed(0)} / ${(p.total / 1048576).toFixed(0)} MB`; renderCompare(); } });
      for (const enh of variants) {
        const label = variantName(key, enh);
        const vkey = variantOf(key, enh);
        const items = [];
        let msSum = 0, msN = 0;
        for (let i = 0; i < sample.length; i++) {
          const s = sample[i];
          let rec = await db.get('embeddings', [vkey, s.photoId]);
          if (!rec) {
            const photo = await db.get('photos', s.photoId);
            if (!photo) continue;
            const c = await blobToCanvas(photo.blob);
            const t0 = performance.now();
            const vec = await exclusive(() => engine.embed(prep(c, enh)));
            msSum += performance.now() - t0;
            msN++;
            rec = { model: vkey, photoId: s.photoId, productId: s.productId, vec };
            await db.put('embeddings', rec);
          }
          items.push({ productId: s.productId, photoId: s.photoId, t: s.t, vec: rec.vec });
          cmp.status = `${label}: ${i + 1} / ${sample.length} fotoğraf`;
          cmp.progress = (step + (i + 1) / sample.length) / total;
          if (i % 3 === 0) renderCompare();
        }
        if (msN < 3) {
          for (let i = 0; i < 3; i++) {
            const photo = await db.get('photos', sample[i % sample.length].photoId);
            const c = await blobToCanvas(photo.blob);
            const t0 = performance.now();
            await exclusive(() => engine.embed(prep(c, enh)));
            msSum += performance.now() - t0;
            msN++;
          }
        }
        let top1 = 0, top3 = 0, marginSum = 0, nEval = 0;
        for (const it of items) {
          // Kendisini ve aynı seri çekimdeki kardeşlerini çıkar
          const skip = new Set(items.filter((o) => o.productId === it.productId && Math.abs(o.t - it.t) < BURST_MS).map((o) => o.photoId));
          if (!items.some((o) => o.productId === it.productId && !skip.has(o.photoId))) continue;
          const ranked = rankProducts(it.vec, items, skip);
          nEval++;
          if (ranked[0]?.productId === it.productId) top1++;
          if (ranked.slice(0, 3).some((r) => r.productId === it.productId)) top3++;
          const right = ranked.find((r) => r.productId === it.productId)?.score ?? 0;
          const wrong = ranked.find((r) => r.productId !== it.productId)?.score ?? 0;
          marginSum += (right - wrong) * 100;
        }
        if (!nEval) throw new Error('Her ürün için farklı zamanlarda çekilmiş fotoğraf gerekiyor (aynı seri çekim sayılmaz)');
        cmp.results.push({ key, enh, top1: top1 / nEval, top3: top3 / nEval, margin: marginSum / nEval, nEval, ms: msSum / msN, device: `${engine.device} · ${engine.dtype}`, n: items.length, products: productCount });
        step++;
        cmp.progress = step / total;
        renderCompare();
      }
    } catch (e) {
      console.error(e);
      cmp.results.push({ key, enh: false, error: e.message || String(e) });
      step += variants.length;
      cmp.progress = step / total;
      renderCompare();
    } finally {
      if (engine) await exclusive(() => engine.dispose());
    }
  }
  cmp.running = false;
  cmp.status = `Karşılaştırma bitti (${nowTime()}).`;
  if (!$('#admin').hidden && currentTab === 'model') renderModelPane();
  await rebuildIndex();
  startModel();
}

// --- Terazi (R4) sekmesi ---
const PRESETS = [['Sağ ok', 'KRIGHT'], ['Enter', 'KENTER'], ['586 beklemesi (1,2 sn)', 'W1200'], ['Sağ ok + Enter', 'KRIGHT W400 KENTER'], ['Hiçbiri', '']];
const TEST_KEYS = [['Sağ ok', 'RIGHT'], ['Sol ok', 'LEFT'], ['Yukarı ok', 'UP'], ['Aşağı ok', 'DOWN'], ['Enter', 'ENTER'], ['Tuş takımı Enter', 'KPENTER'], ['Esc', 'ESC'], ['Geri sil', 'BKSP'], ['Tab', 'TAB'], ['Boşluk', 'SPACE'], ['Num Lock', 'NUMLOCK'],
  ['Home', 'HOME'], ['End', 'END'], ['Page Up', 'PGUP'], ['Page Down', 'PGDN'], ['Insert', 'INSERT'], ['Delete', 'DELETE'], ['Tuş takımı +', 'KPPLUS'], ['Tuş takımı -', 'KPMINUS'], ['Tuş takımı *', 'KPSTAR'], ['Tuş takımı /', 'KPSLASH'], ['Tuş takımı .', 'KPDOT'],
  ...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`]), ['P', 'P']];
const TOKEN_RE = /^(K[A-Z0-9_]+|W\d{1,5}|[DN]\d{1,8})$/;

// PLU tuşu bulucu: terazinin PC klavyesinde hangi tuşu PLU tuşu olarak okuduğunu sırayla dener.
// Denenip PLU olmadığı görülenler: rakamlar (rakam yazar), harfler (A–Z = 1–26. hızlı tuş), Enter (girişi siler),
// F1 (menü), F10 ve Delete (boş etiket), F2–F9, F11, F12, oklar, Home, End, Page Down, Insert, Tab, Boşluk,
// tuş takımı + - * / . Enter.
const FINDER_KEYS = [
  // Şu anki R4 programıyla da gönderilebilenler
  ['KPGUP', 'Page Up'], ['KBKSP', 'Geri sil (Backspace)'], ['KNUMLOCK', 'Num Lock'], ['KESC', 'Esc'],
  // Aşağıdakiler için R4 programının güncel olması gerekir
  ['KSLASH', '/ (eğik çizgi)'], ['KPERIOD', '. (nokta)'], ['KCOMMA', ', (virgül)'], ['KMINUS', '- (eksi)'],
  ['KEQUAL', '= (eşittir)'], ['KSEMICOLON', '; (noktalı virgül)'], ['KQUOTE', "' (tırnak)"],
  ['KLBRACKET', '[ (köşeli ayraç)'], ['KRBRACKET', '] (köşeli ayraç)'], ['KBACKSLASH', '\\ (ters eğik çizgi)'],
  ['KGRAVE', '` (ters tırnak)'], ['KINTL', '< > (Türkçe klavyedeki fazladan tuş)'],
  ['KLSHIFT', 'Sol Shift'], ['X59', 'Sağ Shift'], ['KLCTRL', 'Sol Ctrl'], ['XE014', 'Sağ Ctrl'],
  ['KLALT', 'Sol Alt'], ['XE011', 'Sağ Alt (AltGr)'], ['KCAPS', 'Caps Lock'], ['KSCROLL', 'Scroll Lock'],
  ['KAPPS', 'Menü tuşu'], ['KLGUI', 'Sol Windows'], ['XE027', 'Sağ Windows'],
  ['KSHIFT+P', 'Shift + P'], ['KCTRL+P', 'Ctrl + P'], ['KALT+P', 'Alt + P'],
  ['KSHIFT+ENTER', 'Shift + Enter'], ['KCTRL+ENTER', 'Ctrl + Enter'], ['KALT+ENTER', 'Alt + Enter'],
  // Standart dışı kodlar (F13–F24 ve bazı klavyelerdeki ek tuşlar)
  ...[['08', 'F13'], ['10', 'F14'], ['18', 'F15'], ['20', 'F16'], ['28', 'F17'], ['30', 'F18'], ['38', 'F19'],
    ['40', 'F20'], ['48', 'F21'], ['50', 'F22'], ['57', 'F23'], ['5F', 'F24'], ['13', 'Ek tuş 13'], ['51', 'Ek tuş 51'],
    ['64', 'Ek tuş 64'], ['67', 'Ek tuş 67'], ['6A', 'Ek tuş 6A']].map(([c, t]) => [`X${c}`, `${t} (kod ${c})`]),
  // Çoklu ortam / güç tuşları
  ...[['37', 'Güç'], ['3F', 'Uyku'], ['5E', 'Uyan'], ['4D', 'Sonraki parça'], ['15', 'Önceki parça'], ['3B', 'Durdur'],
    ['34', 'Oynat/Duraklat'], ['23', 'Sessiz'], ['32', 'Ses +'], ['21', 'Ses -'], ['50', 'Medya'], ['48', 'E-posta'],
    ['2B', 'Hesap makinesi'], ['40', 'Bilgisayarım'], ['10', 'Web ara'], ['3A', 'Web ana sayfa'], ['38', 'Web geri'],
    ['30', 'Web ileri'], ['28', 'Web dur'], ['20', 'Web yenile'], ['18', 'Sık kullanılanlar']].map(([c, t]) => [`XE0${c}`, `${t} (kod E0 ${c})`]),
];
const FINDER_RES = { ok: 'Doğru ürün geldi ✓', other: 'Başka bir şey oldu', none: 'Tepki yok' };

function finderState() {
  if (!settings.finder || typeof settings.finder !== 'object' || settings.finder.v !== 2) {
    settings.finder = { v: 2, plu: settings.finder?.plu || '', idx: 0, res: {} };
  }
  return settings.finder;
}

function finderHTML() {
  const f = finderState();
  const done = f.idx >= FINDER_KEYS.length;
  const cur = done ? null : FINDER_KEYS[f.idx];
  const tried = FINDER_KEYS.filter(([k]) => f.res[k]);
  return `
    <p class="muted">Seçtiğiniz PLU numarasını yazar, ardından sıradaki tuşa basar. Terazide <b>o PLU'nun ürünü</b> gelirse "Doğru ürün geldi"ye basın; tuş kaydedilir. Denemeden önce terazide <b>586'yı 0</b> yapın (yoksa terazi numarayı kendisi çağırır). Her denemeden önce terazide <b>C</b> ile ekranı temizleyin; menü açılırsa ESC'ye basın.</p>
    <input type="text" inputmode="numeric" id="fPlu" placeholder="Terazide kayıtlı bir PLU (ör. 4060)" value="${esc(f.plu)}">
    <p style="margin:10px 0 6px" id="fNow"><b>${done ? 'Liste bitti. Sonuçların ekran görüntüsünü gönderin.' : `Sıradaki: ${esc(cur[1])} (${f.idx + 1}/${FINDER_KEYS.length})`}</b></p>
    <div class="row">
      <button class="btn" id="fTry" type="button" ${done ? 'disabled' : ''}>Dene</button>
      <button class="btn ghost" id="fPrev" type="button" ${f.idx === 0 ? 'disabled' : ''}>← Önceki</button>
      <button class="btn ghost" id="fSkip" type="button" ${done ? 'disabled' : ''}>Atla →</button>
    </div>
    <div class="row" id="fAns" hidden style="margin-top:8px">
      <button class="btn" id="fOk" type="button">Doğru ürün geldi</button>
      <button class="btn ghost" id="fOther" type="button">Başka bir şey oldu</button>
      <button class="btn ghost" id="fNone" type="button">Tepki yok</button>
    </div>
    <details style="margin-top:8px"><summary>Sonuçlar (${tried.length})</summary>
      <div class="log">${esc(tried.map(([k, t]) => `${t}: ${FINDER_RES[f.res[k]]}`).join('\n') || 'Henüz deneme yok')}</div>
    </details>
    <button class="btn small ghost" id="fReset" type="button" style="margin-top:8px">Baştan başla</button>`;
}

function bindFinder(box) {
  const f = finderState();
  const rerender = () => { box.innerHTML = finderHTML(); bindFinder(box); };
  const move = (d) => { f.idx = Math.max(0, Math.min(FINDER_KEYS.length, f.idx + d)); saveSettings(); rerender(); };
  $('#fPlu', box).onchange = (e) => { f.plu = cleanPLU(e.target.value); saveSettings(); };
  $('#fPrev', box).onclick = () => move(-1);
  $('#fSkip', box).onclick = () => move(1);
  $('#fReset', box).onclick = () => { settings.finder = { v: 2, plu: f.plu, idx: 0, res: {} }; saveSettings(); box.innerHTML = finderHTML(); bindFinder(box); };
  $('#fTry', box).onclick = async () => {
    const plu = cleanPLU($('#fPlu', box).value);
    if (!plu) return toast('Önce terazide kayıtlı bir PLU numarası yazın', 'err');
    if (!r4.connected) return toast('Önce R4\'e bağlanın', 'err');
    f.plu = plu;
    const digits = settings.pluDigits > 0 ? plu.padStart(settings.pluDigits, '0') : plu;
    const [cmd, label] = FINDER_KEYS[f.idx];
    const reply = await r4.send(`${settings.digitMode}${digits} W300 ${cmd}`).catch((e) => 'ERR ' + e.message);
    if (reply.includes('bilinmiyor') || reply.includes('komut yok')) return toast('Bu tuş için R4 programı güncel olmalı. Şimdilik "Atla"ya basın.', 'err', 6000);
    if (reply.startsWith('ERR')) return toast(`${label}: ${reply}`, 'err');
    toast(`${plu} + ${label} gönderildi. Terazide ne oldu?`, 'info', 4000);
    $('#fAns', box).hidden = false;
  };
  const answer = (r) => {
    const [key, label] = FINDER_KEYS[f.idx];
    f.res[key] = r;
    if (r === 'ok') {
      settings.afterPlu = `W300 ${key}`;
      saveSettings();
      toast(`Bulundu: ${label}. PLU'dan sonra basılacak tuş olarak kaydedildi.`, 'ok', 6000);
      renderR4Pane();
      return;
    }
    move(1);
  };
  $('#fOk', box).onclick = () => answer('ok');
  $('#fOther', box).onclick = () => answer('other');
  $('#fNone', box).onclick = () => answer('none');
}

function renderR4Pane() {
  pane.innerHTML = `
    ${r4.supported ? '' : '<p class="start">Bu tarayıcı Bluetooth desteklemiyor. Android\'de Chrome kullanın.</p>'}
    <div class="card"><h4>Bağlantı</h4><p class="muted" id="r4State">${esc(r4StateText())}</p>
      <div class="row"><button class="btn" id="r4Con" type="button">Bağlan</button><button class="btn ghost" id="r4Dis" type="button">Bağlantıyı kes</button></div></div>
    <h3>PLU nasıl gönderilsin?</h3>
    <label class="f" for="digits">PLU hane sayısı</label>
    <select id="digits">${[[4, '4 hane (12 → 0012)'], [5, '5 hane'], [6, '6 hane'], [0, 'Doldurma yok (12 → 12)']].map(([v, t]) => `<option value="${v}" ${settings.pluDigits === v ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <label class="f" for="dmode">Rakam tuşları</label>
    <select id="dmode"><option value="D" ${settings.digitMode === 'D' ? 'selected' : ''}>Klavyenin üst sırasındaki rakamlar</option><option value="N" ${settings.digitMode === 'N' ? 'selected' : ''}>Sağdaki rakam tuş takımı</option></select>
    <label class="f" for="after">PLU'dan sonra basılacak tuşlar</label>
    <input type="text" id="after" value="${esc(settings.afterPlu)}" autocapitalize="characters" spellcheck="false" autocomplete="off">
    <div class="preset">${PRESETS.map(([t, v]) => `<button class="btn small ghost" type="button" data-pre="${esc(v)}">${esc(t)}</button>`).join('')}</div>
    <p class="muted">PLU 12 için gönderilecek komut: <b id="seqPrev">${esc(pluSequence('12'))}</b></p>
    <h3>PLU tuşu bulucu</h3>
    <div class="card" id="finderBox">${finderHTML()}</div>
    <h3>Tuş testi</h3>
    <p class="muted">Tuşları tek tek göndermek için. Bulduğunuz tuşu yukarıdaki kutuya yazın.</p>
    <div class="preset">${TEST_KEYS.map(([t, k]) => `<button class="btn small" type="button" data-key="${k}">${esc(t)}</button>`).join('')}</div>
    <div class="row" style="margin-top:10px"><input type="text" inputmode="numeric" id="testPlu" placeholder="Test PLU (ör. 12)" style="flex:1"><button class="btn" id="testGo" type="button">PLU gönder</button><button class="btn ghost" id="digitsOnly" type="button">Yalnız rakamlar</button></div>
    <h3>Harf tuşları</h3>
    <p class="muted">Terazi bazı harfleri hızlı tuş gibi okuyabilir (ör. P, kayıtlı bir ürünü çağırdı).</p>
    <div class="preset">${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => `<button class="btn small ghost" type="button" data-key="${c}">${c}</button>`).join('')}</div>
    <div class="row" style="margin-top:10px"><input type="text" id="rawCmd" placeholder="Serbest komut (ör. KZ veya D12 W500 KZ)" autocapitalize="characters" spellcheck="false" autocomplete="off" style="flex:1"><button class="btn" id="rawGo" type="button">Gönder</button></div>
    <h3>R4 mesajları</h3>
    <div class="log" id="r4Log">${esc(r4Log.join('\n'))}</div>`;
  $('#r4Con').onclick = connectR4;
  $('#r4Dis').onclick = () => r4.disconnect();
  bindFinder($('#finderBox'));
  const prev = () => { $('#seqPrev').textContent = pluSequence('12'); };
  $('#digits').onchange = (e) => { settings.pluDigits = Number(e.target.value); saveSettings(); prev(); };
  $('#dmode').onchange = (e) => { settings.digitMode = e.target.value; saveSettings(); prev(); };
  const after = $('#after');
  const applyAfter = () => {
    const tokens = after.value.toUpperCase().trim().split(/\s+/).filter(Boolean);
    const bad = tokens.find((t) => !TOKEN_RE.test(t));
    if (bad) { toast(`"${bad}" anlaşılmadı. Örnek: KRIGHT W400 KENTER`, 'err', 4500); return; }
    settings.afterPlu = tokens.join(' ');
    after.value = settings.afterPlu;
    saveSettings();
    prev();
  };
  after.onchange = applyAfter;
  for (const b of $$('[data-pre]', pane)) b.onclick = () => { after.value = b.dataset.pre; applyAfter(); };
  for (const b of $$('[data-key]', pane)) {
    b.onclick = async () => {
      if (!r4.connected) return toast('Önce R4\'e bağlanın', 'err');
      const reply = await r4.send('K' + b.dataset.key).catch((e) => 'ERR ' + e.message);
      toast(`${b.textContent}: ${reply}`, reply.startsWith('OK') ? 'info' : 'err');
    };
  }
  $('#rawGo').onclick = async () => {
    const cmd = $('#rawCmd').value.trim().toUpperCase().replace(/\s+/g, ' ');
    if (!cmd) return;
    if (!r4.connected) return toast('Önce R4\'e bağlanın', 'err');
    const reply = await r4.send(cmd).catch((e) => 'ERR ' + e.message);
    toast(`${cmd}: ${reply}`, reply.startsWith('OK') ? 'info' : 'err');
  };
  $('#testGo').onclick = async () => {
    const v = cleanPLU($('#testPlu').value);
    if (v) await sendPLU(v, `Test PLU ${v}`);
  };
  $('#digitsOnly').onclick = async () => {
    const v = cleanPLU($('#testPlu').value);
    if (!v) return;
    if (!r4.connected) return toast('Önce R4\'e bağlanın', 'err');
    const digits = settings.pluDigits > 0 ? v.padStart(settings.pluDigits, '0') : v;
    const reply = await r4.send(settings.digitMode + digits).catch((e) => 'ERR ' + e.message);
    toast(`Rakamlar: ${reply}`, reply.startsWith('OK') ? 'info' : 'err');
  };
}

// --- Ayarlar sekmesi ---
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });

function renderSettingsPane() {
  pane.innerHTML = `
    <h3>Tepsi alanı</h3>
    <p class="muted">Sarı çerçeve tepsinin tamamını kapsasın, tepsinin dışını almasın.</p>
    <div class="vwrap teachcam"><video playsinline muted autoplay></video><div class="roi"></div></div>
    ${[['x', 'Soldan'], ['y', 'Üstten'], ['w', 'Genişlik'], ['h', 'Yükseklik']].map(([k, t]) => `<label class="f" for="roi_${k}">${t}: <span id="roiv_${k}">${Math.round(settings.roi[k] * 100)}%</span></label><input class="range" type="range" id="roi_${k}" data-roi="${k}" min="0" max="100" value="${Math.round(settings.roi[k] * 100)}">`).join('')}
    <h3>Otomatik algılama</h3>
    <div class="row"><button class="btn" id="saveEmpty" type="button">Boş tepsiyi kaydet</button></div>
    <p class="muted" id="emptyState">${emptyRef ? 'Boş tepsi kayıtlı.' : 'Boş tepsi henüz kaydedilmedi.'} Işık değişirse ya da kamerayı oynatırsanız yeniden kaydedin.</p>
    <label class="switch"><span>Ürün konunca kendiliğinden tanı</span><input type="checkbox" id="auto" ${settings.autoDetect ? 'checked' : ''}></label>
    <label class="f" for="sens">Hassasiyet: <span id="sensV">${settings.sensitivity}</span></label>
    <input class="range" type="range" id="sens" min="1" max="100" value="${settings.sensitivity}">
    <h3>Ekran</h3>
    <label class="f" for="topN">Gösterilecek öneri sayısı</label>
    <select id="topN">${[2, 3, 4, 6].map((n) => `<option value="${n}" ${n === settings.topN ? 'selected' : ''}>${n}</option>`).join('')}</select>
    <label class="f" for="minS">Güven eşiği: <span id="minSV">%${settings.minScore}</span></label>
    <input class="range" type="range" id="minS" min="20" max="95" step="5" value="${settings.minScore}">
    <p class="muted">Bu oranın altındaki tahminlerde "Emin değil" yazar ve kart soluk görünür. Satışta doğru ürünlerin yüzdesine bakıp eşiği biraz altına ayarlayın. Model değiştirirseniz oranlar da değişir.</p>
    <label class="switch"><span>Ekran hep açık kalsın</span><input type="checkbox" id="awake" ${settings.keepAwake ? 'checked' : ''}></label>
    <label class="f" for="cam">Kamera</label>
    <select id="cam"><option value="">Arka kamera (varsayılan)</option></select>
    <h3>Yönetim PIN'i</h3>
    <p class="muted">${settings.pin ? 'PIN belirlenmiş.' : 'PIN yok: müşteriler de bu ekrana girebilir. Bir PIN belirleyin.'}</p>
    <div class="row"><button class="btn ghost" id="setPin" type="button">${settings.pin ? 'PIN\'i değiştir' : 'PIN belirle'}</button>${settings.pin ? '<button class="btn ghost" id="clearPin" type="button">PIN\'i kaldır</button>' : ''}</div>
    <h3>Depolama</h3>
    <p class="muted" id="storeInfo">Hesaplanıyor…</p>
    <div class="row"><button class="btn ghost" id="persist" type="button">Kalıcı depolama iste</button>${installEvt ? '<button class="btn" id="install" type="button">Ana ekrana ekle</button>' : ''}</div>
    <p class="muted">Sürüm ${APP_VERSION}</p>`;
  const v = $('video', pane);
  attachStream(v);
  if (video.videoWidth) $('.vwrap', pane).style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  renderRois();
  for (const r of $$('[data-roi]', pane)) {
    r.oninput = () => {
      const k = r.dataset.roi;
      settings.roi[k] = Number(r.value) / 100;
      const roi = settings.roi;
      roi.x = Math.min(roi.x, 0.9);
      roi.y = Math.min(roi.y, 0.9);
      roi.w = Math.max(0.1, Math.min(roi.w, 1 - roi.x));
      roi.h = Math.max(0.1, Math.min(roi.h, 1 - roi.y));
      for (const kk of ['x', 'y', 'w', 'h']) { $(`#roi_${kk}`).value = Math.round(roi[kk] * 100); $(`#roiv_${kk}`).textContent = Math.round(roi[kk] * 100) + '%'; }
      renderRois();
    };
    r.onchange = () => { saveSettings(); };
  }
  $('#saveEmpty').onclick = saveEmptyTray;
  $('#auto').onchange = (e) => { settings.autoDetect = e.target.checked; saveSettings(); clearSale(); };
  $('#sens').oninput = (e) => { settings.sensitivity = Number(e.target.value); $('#sensV').textContent = settings.sensitivity; };
  $('#sens').onchange = () => saveSettings();
  $('#topN').onchange = (e) => { settings.topN = Number(e.target.value); saveSettings(); };
  $('#minS').oninput = (e) => { settings.minScore = Number(e.target.value); $('#minSV').textContent = '%' + settings.minScore; saveSettings(); };
  $('#awake').onchange = (e) => { settings.keepAwake = e.target.checked; saveSettings(); keepAwake(); };
  fillCameraList();
  $('#setPin').onclick = changePin;
  $('#clearPin')?.addEventListener('click', async () => { if (await confirmDialog('PIN kaldırılsın mı?', 'Kaldır')) { settings.pin = ''; await saveSettings(); renderSettingsPane(); } });
  $('#persist').onclick = async () => {
    const ok = await navigator.storage?.persist?.().catch(() => false);
    toast(ok ? 'Kalıcı depolama verildi' : 'Tarayıcı şimdilik izin vermedi; uygulamayı ana ekrana ekleyip tekrar deneyin', ok ? 'info' : 'err', 5000);
    showStorage();
  };
  $('#install')?.addEventListener('click', async () => { installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; renderSettingsPane(); });
  showStorage();
}

async function fillCameraList() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const sel = $('#cam');
    if (!sel) return;
    sel.innerHTML = '<option value="">Arka kamera (varsayılan)</option>' + devs.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === settings.cameraId ? 'selected' : ''}>${esc(d.label || 'Kamera ' + (i + 1))}</option>`).join('');
    sel.onchange = async () => { settings.cameraId = sel.value; await saveSettings(); await startCamera(); };
  } catch {}
}

async function showStorage() {
  const el = $('#storeInfo');
  if (!el) return;
  try {
    const est = await navigator.storage.estimate();
    const persisted = await navigator.storage.persisted?.();
    el.textContent = `Kullanılan ${(est.usage / 1048576).toFixed(0)} MB · kota ${(est.quota / 1073741824).toFixed(1)} GB · kalıcı depolama: ${persisted ? 'evet' : 'hayır'}`;
  } catch {
    el.textContent = 'Depolama bilgisi alınamadı';
  }
}

async function saveEmptyTray() {
  const frames = [];
  for (let i = 0; i < 6; i++) { const g = sampleGray(); if (g) frames.push(g); await sleep(150); }
  if (!frames.length) return toast('Kamera görüntüsü yok', 'err');
  const ref = new Float32Array(1024);
  for (const f of frames) for (let i = 0; i < 1024; i++) ref[i] += f[i] / frames.length;
  emptyRef = ref;
  await db.put('settings', emptyRef, 'emptyRef');
  const st = $('#emptyState');
  if (st) st.textContent = 'Boş tepsi kaydedildi.';
  toast('Boş tepsi kaydedildi');
  clearSale();
  renderStart();
}

async function changePin() {
  const first = await pinDialog('Yeni PIN (4–8 rakam)', null);
  if (!first) return;
  if (first.length < 4) return toast('PIN en az 4 rakam olmalı', 'err');
  const again = await pinDialog('Yeni PIN\'i tekrar girin', null);
  if (again !== first) return toast('PIN\'ler aynı değil', 'err');
  settings.pin = first;
  await saveSettings();
  toast('PIN kaydedildi');
  renderSettingsPane();
}

// --- Yedek sekmesi ---
function renderBackupPane() {
  pane.innerHTML = `
    <h3>Yedeği indir</h3>
    <p class="muted">Ürün listesi, öğretme fotoğrafları ve ayarlar tek bir dosyaya kaydedilir (${products.length} ürün, ${totalPhotos()} fotoğraf). Dosyayı WhatsApp'tan kendinize ya da Drive'a gönderin.</p>
    <div class="row"><button class="btn" id="exp" type="button">Yedeği indir</button></div>
    <h3>Yedekten geri yükle</h3>
    <p class="muted">Bu cihazdaki bütün ürünler silinir, yerine yedektekiler yüklenir. Parmak izleri yedeğe konmaz; geri yüklemeden sonra cihaz onları yeniden hesaplar.</p>
    <input type="file" id="imp" accept="application/json,.json">`;
  $('#exp').onclick = exportBackup;
  $('#imp').onchange = (e) => { const f = e.target.files?.[0]; if (f) importBackup(f); e.target.value = ''; };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function base64ToBlob(b64, type = 'image/jpeg') {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function exportBackup() {
  try {
    toast('Yedek hazırlanıyor…');
    const parts = [];
    const { pin, ...safeSettings } = settings;
    parts.push(`{"app":"terazi","format":1,"createdAt":${JSON.stringify(new Date().toISOString())},"settings":${JSON.stringify(safeSettings)},"products":${JSON.stringify(products.map(({ id, name, plu }) => ({ id, name, plu })))},"photos":[`);
    const keys = await db.getAllKeys('photos');
    let first = true;
    for (const k of keys) {
      const ph = await db.get('photos', k);
      if (!ph) continue;
      parts.push((first ? '' : ',') + JSON.stringify({ id: ph.id, productId: ph.productId, data: await blobToBase64(ph.blob) }));
      first = false;
    }
    parts.push(']}');
    const blob = new Blob(parts, { type: 'application/json' });
    const a = document.createElement('a');
    const d = new Date();
    a.href = URL.createObjectURL(blob);
    a.download = `terazi-yedek-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast(`Yedek indirildi (${(blob.size / 1048576).toFixed(1)} MB)`);
  } catch (e) {
    toast('Yedek alınamadı: ' + e.message, 'err', 5000);
  }
}

async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
    if (data.app !== 'terazi' || !Array.isArray(data.products) || !Array.isArray(data.photos)) throw new Error('Bu dosya bir terazi yedeği değil');
  } catch (e) {
    return toast('Dosya okunamadı: ' + e.message, 'err', 5000);
  }
  if (!(await confirmDialog(`Bu cihazdaki ürünler silinip yedekteki ${data.products.length} ürün ve ${data.photos.length} fotoğraf yüklensin mi?`, 'Geri yükle', true))) return;
  try {
    await db.wipe();
    const idMap = new Map();
    for (const p of data.products) {
      const id = await db.add('products', { name: String(p.name), plu: cleanPLU(p.plu), createdAt: Date.now() });
      idMap.set(p.id, id);
    }
    for (const ph of data.photos) {
      const pid = idMap.get(ph.productId);
      if (pid) await db.add('photos', { productId: pid, blob: base64ToBlob(ph.data), createdAt: Date.now() });
    }
    if (data.settings) {
      const keep = { pin: settings.pin, model: settings.model, cameraId: settings.cameraId };
      settings = { ...structuredClone(DEFAULTS), ...data.settings, ...keep };
      settings.roi = { ...DEFAULTS.roi, ...(data.settings.roi || {}) };
      await saveSettings();
      renderRois();
    }
    await refreshProducts();
    await rebuildIndex();
    toast('Yedek yüklendi; fotoğraflar arka planda işleniyor');
    scheduleEmbedding();
    renderBackupPane();
  } catch (e) {
    toast('Geri yükleme hatası: ' + e.message, 'err', 6000);
  }
}

// ---------- Ekran açık kalsın ----------
let wakeLock = null;
async function keepAwake() {
  try {
    if (!settings.keepAwake) { await wakeLock?.release(); wakeLock = null; return; }
    if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen');
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

// ---------- Başlangıç ----------
async function init() {
  try {
    await openDB();
  } catch (e) {
    setHint('Veritabanı açılamadı: ' + e.message);
    return;
  }
  await loadSettings();
  await refreshProducts();
  await rebuildIndex();
  renderRois();
  renderModelChip();
  renderR4Chip();
  clearSale();
  renderStart();
  startCamera();
  keepAwake();
  if ('serviceWorker' in navigator) {
    // Yeni sürüm yüklenince sayfayı bir kez kendiliğinden yenile (veriler IndexedDB'de kalır).
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update())
      .catch((e) => console.warn('Service worker', e));
  }
  navigator.storage?.persist?.().catch(() => {});
  r4.restore().then((ok) => { if (ok) toast('R4\'e yeniden bağlanıldı'); });
  maybeStartModel();
}

init();
