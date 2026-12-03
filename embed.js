// embed.js — Fotoğraftan "parmak izi" (gömme vektörü) çıkaran modeller.
// MobileNet-V3 Large Google'ın MediaPipe kütüphanesiyle, diğerleri Transformers.js ile çalışır.
// Modeller ilk kullanımda indirilir ve tarayıcının önbelleğinde saklanır; sonra internet gerekmez.

const TJS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const MP_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3';
const MODEL_CACHE = 'terazi-models-v1';

export const MODELS = {
  'dinov2-base': {
    name: 'DINOv2 Base',
    kind: 'hf',
    id: 'Xenova/dinov2-base',
    params: '86M',
    sizeMB: { gpu: 175, cpu: 90 },
    note: 'Varsayılan model',
  },
  'mobilenet-v3-large': {
    name: 'MobileNet-V3 Large',
    kind: 'mediapipe',
    url: 'https://huggingface.co/litert-community/MediaPipe-ImageEmbedder-MobileNet-V3-Large/resolve/main/mobilenet_v3_large.tflite',
    params: '≈4M',
    sizeMB: { gpu: 15, cpu: 15 },
    note: 'En küçük ve en hızlı',
  },
  'dinov3-base': {
    name: 'DINOv3 Base',
    kind: 'hf',
    id: 'onnx-community/dinov3-vitb16-pretrain-lvd1689m-ONNX',
    external: true,
    params: '86M',
    sizeMB: { gpu: 60, cpu: 90 },
    note: 'Meta\'nın yeni modeli (DINOv3 lisansı)',
  },
  'siglip2-base': {
    name: 'SigLIP 2 Base',
    kind: 'siglip',
    id: 'onnx-community/siglip2-base-patch16-256-ONNX',
    params: '93M',
    sizeMB: { gpu: 190, cpu: 95 },
    note: 'Google\'ın görüntü-metin modeli',
  },
  'dinov2-large': {
    name: 'DINOv2 Large',
    kind: 'hf',
    id: 'Xenova/dinov2-large',
    params: '300M',
    sizeMB: { gpu: 610, cpu: 310 },
    heavy: true,
    note: 'Çok büyük indirme, yavaş',
  },
};

export const DEFAULT_MODEL = 'dinov2-base';

let gpuInfoPromise = null;
export function gpuInfo() {
  if (!gpuInfoPromise) {
    gpuInfoPromise = (async () => {
      try {
        if (!('gpu' in navigator)) return { ok: false, f16: false };
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) return { ok: false, f16: false };
        return { ok: true, f16: adapter.features.has('shader-f16') };
      } catch {
        return { ok: false, f16: false };
      }
    })();
  }
  return gpuInfoPromise;
}

// Hangi cihaz ve hassasiyetle deneneceğinin sırası. İlki olmazsa sıradakine geçilir.
function plansFor(key, gpu) {
  const plans = [];
  if (key === 'dinov3-base') {
    if (gpu.ok) plans.push({ device: 'webgpu', dtype: 'q4' });
    plans.push({ device: 'wasm', dtype: 'q8' });
  } else {
    if (gpu.ok && gpu.f16) plans.push({ device: 'webgpu', dtype: 'fp16' });
    plans.push({ device: 'wasm', dtype: 'q8' });
  }
  return plans;
}

export async function expectedSizeMB(key) {
  const g = await gpuInfo();
  const cfg = MODELS[key];
  const usesGpu = key === 'mobilenet-v3-large' ? false : plansFor(key, g)[0].device === 'webgpu';
  return usesGpu ? cfg.sizeMB.gpu : cfg.sizeMB.cpu;
}

// ---- Yardımcılar ----

function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
  if (e === 0x1f) return f ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

function toFloat32(t) {
  const d = t.data;
  if (d instanceof Float32Array) return d;
  if (typeof Float16Array !== 'undefined' && d instanceof Float16Array) return Float32Array.from(d);
  if (t.type === 'float16' && d instanceof Uint16Array) {
    const out = new Float32Array(d.length);
    for (let i = 0; i < d.length; i++) out[i] = halfToFloat(d[i]);
    return out;
  }
  return Float32Array.from(d);
}

export function l2normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

// İlerlemeyi dosya dosya toplayıp tek bir yüzdeye çevirir.
function progressAggregator(onProgress) {
  const files = new Map();
  return (e) => {
    if (!onProgress || !e) return;
    const file = e.file || e.name || 'dosya';
    if (e.status === 'progress' && e.total) {
      files.set(file, { loaded: e.loaded || 0, total: e.total });
    } else if (e.status === 'done') {
      const f = files.get(file);
      if (f) f.loaded = f.total;
    }
    let loaded = 0, total = 0;
    for (const f of files.values()) { loaded += f.loaded; total += f.total; }
    onProgress({ loaded, total, file });
  };
}

async function fetchCached(url, onProgress) {
  const cache = await caches.open(MODEL_CACHE);
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok) throw new Error('Model indirilemedi (' + res.status + ')');
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.({ loaded, total: total || loaded, file: url });
  }
  const blob = new Blob(chunks);
  await cache.put(url, new Response(blob, { headers: { 'content-type': 'application/octet-stream' } }));
  return blob.arrayBuffer();
}

function blankCanvas() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#7f7f7f';
  ctx.fillRect(0, 0, 64, 64);
  return c;
}

let tjsPromise = null;
function loadTransformers() {
  if (!tjsPromise) {
    tjsPromise = import(TJS_URL).then((T) => {
      T.env.allowLocalModels = false;
      T.env.useBrowserCache = true;
      return T;
    }).catch((e) => {
      tjsPromise = null; // internet gelince yeniden denenebilsin
      throw new Error('Yapay zekâ kütüphanesi indirilemedi. İnternet bağlantısını kontrol edin. (' + e.message + ')');
    });
  }
  return tjsPromise;
}

// ---- Motorlar ----

async function createHFEngine(key, cfg, onProgress) {
  const T = await loadTransformers();
  const gpu = await gpuInfo();
  const progress = progressAggregator(onProgress);
  const processor = await T.AutoProcessor.from_pretrained(cfg.id, { progress_callback: progress });
  let lastError = null;
  for (const plan of plansFor(key, gpu)) {
    let model = null;
    try {
      const opts = { device: plan.device, dtype: plan.dtype, progress_callback: progress };
      if (cfg.external) opts.use_external_data_format = true;
      model = cfg.kind === 'siglip'
        ? await T.SiglipVisionModel.from_pretrained(cfg.id, opts)
        : await T.AutoModel.from_pretrained(cfg.id, opts);
      const engine = {
        key,
        name: cfg.name,
        device: plan.device === 'webgpu' ? 'GPU' : 'İşlemci',
        dtype: plan.dtype,
        async embed(canvas) {
          const image = T.RawImage.fromCanvas(canvas).rgb();
          const inputs = await processor(image);
          const out = await model(inputs);
          const pooled = out.pooler_output ?? out.image_embeds;
          let v;
          if (pooled) {
            v = toFloat32(pooled);
          } else {
            const h = out.last_hidden_state;
            const dim = h.dims[h.dims.length - 1];
            v = toFloat32(h).slice(0, dim); // [CLS] belirteci
          }
          return l2normalize(v);
        },
        async dispose() {
          try { await model.dispose(); } catch {}
        },
      };
      await engine.embed(blankCanvas()); // ısındırma ve çalıştığını doğrulama
      return engine;
    } catch (e) {
      lastError = e;
      console.warn(`${cfg.name} ${plan.device}/${plan.dtype} ile açılamadı`, e);
      try { await model?.dispose(); } catch {}
    }
  }
  throw lastError || new Error(cfg.name + ' açılamadı');
}

async function createMediaPipeEngine(key, cfg, onProgress) {
  const mp = await import(MP_BASE + '/vision_bundle.mjs');
  const fileset = await mp.FilesetResolver.forVisionTasks(MP_BASE + '/wasm');
  const buf = new Uint8Array(await fetchCached(cfg.url, onProgress));
  let embedder = null;
  let device = 'GPU';
  for (const delegate of ['GPU', 'CPU']) {
    try {
      embedder = await mp.ImageEmbedder.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: buf, delegate },
        runningMode: 'IMAGE',
        l2Normalize: true,
        quantize: false,
      });
      device = delegate === 'GPU' ? 'GPU' : 'İşlemci';
      break;
    } catch (e) {
      console.warn('MediaPipe ' + delegate + ' ile açılamadı', e);
    }
  }
  if (!embedder) throw new Error('MobileNet-V3 açılamadı');
  const engine = {
    key,
    name: cfg.name,
    device,
    dtype: 'fp32',
    async embed(canvas) {
      const r = embedder.embed(canvas);
      return l2normalize(Float32Array.from(r.embeddings[0].floatEmbedding));
    },
    async dispose() {
      try { embedder.close(); } catch {}
    },
  };
  await engine.embed(blankCanvas());
  return engine;
}

export async function createEngine(key, onProgress) {
  const cfg = MODELS[key];
  if (!cfg) throw new Error('Bilinmeyen model: ' + key);
  return cfg.kind === 'mediapipe'
    ? createMediaPipeEngine(key, cfg, onProgress)
    : createHFEngine(key, cfg, onProgress);
}

// ---- Benzerlik ve sıralama ----

export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// items: [{ productId, photoId, vec }]. Her ürün için en benzer iki fotoğrafa bakar.
export function rankProducts(query, items, excludePhotoId = null) {
  const best = new Map();
  for (const it of items) {
    if (excludePhotoId instanceof Set ? excludePhotoId.has(it.photoId) : it.photoId === excludePhotoId) continue;
    const s = dot(query, it.vec);
    let a = best.get(it.productId);
    if (!a) { a = [-2, -2]; best.set(it.productId, a); }
    if (s > a[0]) { a[1] = a[0]; a[0] = s; } else if (s > a[1]) { a[1] = s; }
  }
  const out = [];
  for (const [productId, a] of best) {
    const score = a[1] > -2 ? a[0] * 0.7 + a[1] * 0.3 : a[0];
    out.push({ productId, score, best: a[0] });
  }
  out.sort((x, y) => y.score - x.score);
  return out;
}
