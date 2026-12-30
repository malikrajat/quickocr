/**
 * Hands traineddata bytes to Tesseract.js.
 *
 * tesseract.js 5.1.1 has two ways to receive a language, and neither is usable
 * as-is here:
 *   - `{ code, data }` objects: the worker joins `data` (the bytes) into the
 *     language name when it initialises, so it tries to open a file called
 *     "31,139,8,8,...".
 *   - a plain language code: the worker looks for `<cachePath>/<lang>.traineddata`
 *     in IndexedDB (idb-keyval, database "keyval-store") before it fetches anything.
 *
 * So the bytes are staged under the exact key the worker reads, right before the
 * worker is created. The staged copy is always overwritten from the verified
 * source (bundled file or language store), so a stale model can never be used.
 * This relies on tesseract.js being pinned (see package.json).
 */

/** Tesseract cache namespace used for every language this extension loads. */
export const TESSDATA_CACHE_PATH = 'quickocr-tessdata';

const KEYVAL_DB = 'keyval-store';
const KEYVAL_STORE = 'keyval';

function openKeyval(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(KEYVAL_DB);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(KEYVAL_STORE)) {
        request.result.createObjectStore(KEYVAL_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open the language cache'));
  });
}

/** Store the model where Tesseract will read it. Always overwrites. */
export async function stageTessdata(code: string, bytes: Uint8Array): Promise<void> {
  const db = await openKeyval();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEYVAL_STORE, 'readwrite');
      tx.objectStore(KEYVAL_STORE).put(bytes, `${TESSDATA_CACHE_PATH}/${code}.traineddata`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Could not stage the language model'));
      tx.onabort = () => reject(tx.error ?? new Error('Staging the language model was aborted'));
    });
  } finally {
    db.close();
  }
}
