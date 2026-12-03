// db.js — Tarayıcının içindeki veritabanı (IndexedDB) için küçük yardımcılar.
// Ürünler, öğretme fotoğrafları, her modelin parmak izleri ve ayarlar burada durur.

const DB_NAME = 'terazi';
const DB_VERSION = 1;
let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('products')) {
        db.createObjectStore('products', { keyPath: 'id', autoIncrement: true });
      }
      if (!db.objectStoreNames.contains('photos')) {
        const s = db.createObjectStore('photos', { keyPath: 'id', autoIncrement: true });
        s.createIndex('productId', 'productId');
      }
      if (!db.objectStoreNames.contains('embeddings')) {
        const s = db.createObjectStore('embeddings', { keyPath: ['model', 'photoId'] });
        s.createIndex('model', 'model');
        s.createIndex('photoId', 'photoId');
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function done(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// fn içinde yalnızca bu işlemin (transaction) isteklerini bekleyin; başka bir şey beklenirse işlem kapanır.
async function run(stores, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve()
      .then(() => fn(t))
      .then((r) => { result = r; })
      .catch((e) => { try { t.abort(); } catch {} reject(e); });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Veritabanı işlemi iptal edildi'));
  });
}

export const db = {
  get: (store, key) => run([store], 'readonly', (t) => done(t.objectStore(store).get(key))),
  getAll: (store) => run([store], 'readonly', (t) => done(t.objectStore(store).getAll())),
  getAllBy: (store, index, value) =>
    run([store], 'readonly', (t) => done(t.objectStore(store).index(index).getAll(value))),
  getAllKeysBy: (store, index, value) =>
    run([store], 'readonly', (t) => done(t.objectStore(store).index(index).getAllKeys(value))),
  countBy: (store, index, value) =>
    run([store], 'readonly', (t) => done(t.objectStore(store).index(index).count(value))),
  // Bir dizindeki ilk kaydı getirir (ör. bir ürünün ilk fotoğrafı).
  firstBy: (store, index, value) =>
    run([store], 'readonly', (t) => new Promise((resolve, reject) => {
      const r = t.objectStore(store).index(index).openCursor(value);
      r.onsuccess = () => resolve(r.result ? r.result.value : null);
      r.onerror = () => reject(r.error);
    })),
  getAllKeys: (store) => run([store], 'readonly', (t) => done(t.objectStore(store).getAllKeys())),
  put: (store, value, key) =>
    run([store], 'readwrite', (t) => done(key === undefined ? t.objectStore(store).put(value) : t.objectStore(store).put(value, key))),
  add: (store, value) => run([store], 'readwrite', (t) => done(t.objectStore(store).add(value))),
  del: (store, key) => run([store], 'readwrite', (t) => done(t.objectStore(store).delete(key))),
  clear: (store) => run([store], 'readwrite', (t) => done(t.objectStore(store).clear())),

  // Bir fotoğrafı ve bütün modellerdeki parmak izlerini siler.
  async deletePhoto(photoId) {
    return run(['photos', 'embeddings'], 'readwrite', async (t) => {
      const keys = await done(t.objectStore('embeddings').index('photoId').getAllKeys(photoId));
      for (const k of keys) t.objectStore('embeddings').delete(k);
      t.objectStore('photos').delete(photoId);
    });
  },

  // Bir ürünü, fotoğraflarını ve parmak izlerini siler.
  async deleteProduct(productId) {
    return run(['products', 'photos', 'embeddings'], 'readwrite', async (t) => {
      const photoIds = await done(t.objectStore('photos').index('productId').getAllKeys(productId));
      for (const pid of photoIds) {
        const keys = await done(t.objectStore('embeddings').index('photoId').getAllKeys(pid));
        for (const k of keys) t.objectStore('embeddings').delete(k);
        t.objectStore('photos').delete(pid);
      }
      t.objectStore('products').delete(productId);
    });
  },

  // Her şeyi siler (yedekten geri yüklemeden önce).
  async wipe() {
    return run(['products', 'photos', 'embeddings'], 'readwrite', (t) => {
      t.objectStore('products').clear();
      t.objectStore('photos').clear();
      t.objectStore('embeddings').clear();
    });
  },
};
