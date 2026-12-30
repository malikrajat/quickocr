/**
 * Local storage for Tesseract language data.
 *
 * Language models are ~2-15 MB each. Bundling every language would balloon the
 * extension, so English ships inside the package and any other language the
 * user wants is fetched once and then kept in IndexedDB forever. After that
 * first fetch the extension is fully offline: recognition never touches the
 * network, which is what the privacy policy promises.
 */

const DB_NAME = 'quickocr-langdata';
const STORE = 'traineddata';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open language cache'));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  const db = await openDb();
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = run(tx.objectStore(STORE));
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error ?? new Error('Language cache error'));
      tx.onabort = () => reject(tx.error ?? new Error('Language cache transaction aborted'));
    });
  } catch {
    // IndexedDB is unavailable in some profiles; callers fall back to the
    // bundled copy, so a cache failure must never break recognition.
    return null;
  } finally {
    db.close();
  }
}

export async function getCachedLanguage(code: string): Promise<Uint8Array | null> {
  const value = await withStore<ArrayBuffer | Uint8Array>('readonly', (store) => store.get(code));
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  return new Uint8Array(value);
}

export async function putCachedLanguage(code: string, data: Uint8Array): Promise<void> {
  // Store a plain ArrayBuffer: some Chromium builds cannot structured-clone a
  // Uint8Array view into IndexedDB reliably.
  const copy = data.slice().buffer;
  await withStore('readwrite', (store) => store.put(copy, code));
}

export async function deleteCachedLanguage(code: string): Promise<void> {
  await withStore('readwrite', (store) => store.delete(code));
}

export async function listCachedLanguages(): Promise<string[]> {
  const keys = await withStore<IDBValidKey[]>('readonly', (store) => store.getAllKeys());
  return (keys ?? []).map((k) => String(k));
}

/**
 * Fetch a language pack from the pinned tessdata source.
 *
 * Only ever called from the settings page behind an explicit user click; it is
 * never part of the recognition path.
 */
export async function downloadLanguage(
  code: string,
  onProgress?: (received: number, total: number) => void,
): Promise<Uint8Array> {
  const fileName = `${encodeURIComponent(code)}.traineddata.gz`;
  // Same integerised LSTM models the build bundles, so a downloaded language
  // behaves identically to the built-in ones. Order matches post-build.js.
  const sources = [
    `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${encodeURIComponent(code)}/4.0.0_best_int/${fileName}`,
    `https://tessdata.projectnaptha.com/4.0.0_best_int/${fileName}`,
    `https://tessdata.projectnaptha.com/4.0.0/${fileName}`,
  ];

  let response: Response | null = null;
  let lastError = 'no source available';
  for (const url of sources) {
    try {
      const candidate = await fetch(url, { cache: 'no-store' });
      if (candidate.ok) {
        response = candidate;
        break;
      }
      lastError = `HTTP ${candidate.status} from ${new URL(url).host}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'network error';
    }
  }
  if (!response) throw new Error(`Language download failed: ${lastError}`);

  const total = Number(response.headers.get('content-length') ?? 0);
  const compressed = await readWithProgress(response, total, onProgress);
  // The server sends the .gz file as-is. Tesseract needs the plain model, so
  // unpack it here; storing the gzip bytes would make the pack unusable.
  const bytes = await gunzipIfNeeded(compressed);
  assertLooksLikeTraineddata(code, bytes);

  await putCachedLanguage(code, bytes);
  return bytes;
}

async function readWithProgress(
  response: Response,
  total: number,
  onProgress?: (received: number, total: number) => void,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(await response.arrayBuffer());

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.length;
      onProgress?.(received, total);
    }
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  const isGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!isGzip) return bytes;
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Reject error pages or truncated files before they are cached and used. */
function assertLooksLikeTraineddata(code: string, bytes: Uint8Array): void {
  const MIN_BYTES = 10_000;
  const looksLikeHtml = bytes[0] === 0x3c; // '<' - an HTML error page served with HTTP 200
  if (bytes.length < MIN_BYTES || looksLikeHtml) {
    throw new Error(`The ${code} download was incomplete or invalid. Try again.`);
  }
}
