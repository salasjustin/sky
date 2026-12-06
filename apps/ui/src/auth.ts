const STORAGE_KEY = "sky.api-key";

/** The key lives in `sessionStorage` only: it ends with the tab, and never reaches a URL, a cookie or `localStorage`. */
export const keyStore = (storage: Storage = sessionStorage) => ({
  load: () => storage.getItem(STORAGE_KEY),
  save: (key: string) => storage.setItem(STORAGE_KEY, key),
  clear: () => storage.removeItem(STORAGE_KEY),
});
