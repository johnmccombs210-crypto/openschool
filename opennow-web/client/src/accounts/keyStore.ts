const DATABASE_NAME = "opennow-web-vault-keys";
const STORE_NAME = "keys";
const DATABASE_VERSION = 1;

function openKeyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    });
    request.addEventListener("success", () => resolve(request.result), { once: true });
    request.addEventListener("error", () => reject(request.error ?? new Error("Could not open the local vault key store.")), { once: true });
    request.addEventListener("blocked", () => reject(new Error("The local vault key store upgrade is blocked by another tab.")), { once: true });
  });
}

export async function storeVaultKey(userId: string, key: CryptoKey): Promise<void> {
  const database = await openKeyDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put(key, userId);
      transaction.addEventListener("complete", () => resolve(), { once: true });
      transaction.addEventListener("error", () => reject(transaction.error ?? new Error("Could not store the local vault key.")), { once: true });
      transaction.addEventListener("abort", () => reject(transaction.error ?? new Error("The local vault key store aborted.")), { once: true });
    });
  } finally {
    database.close();
  }
}

export async function loadVaultKey(userId: string): Promise<CryptoKey | null> {
  const database = await openKeyDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(userId);
      request.addEventListener("success", () => {
        const key: unknown = request.result;
        resolve(key instanceof CryptoKey ? key : null);
      }, { once: true });
      request.addEventListener("error", () => reject(request.error ?? new Error("Could not read the local vault key.")), { once: true });
    });
  } finally {
    database.close();
  }
}

export async function removeVaultKey(userId: string): Promise<void> {
  const database = await openKeyDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).delete(userId);
      transaction.addEventListener("complete", () => resolve(), { once: true });
      transaction.addEventListener("error", () => reject(transaction.error ?? new Error("Could not remove the local vault key.")), { once: true });
      transaction.addEventListener("abort", () => reject(transaction.error ?? new Error("The local vault key store aborted.")), { once: true });
    });
  } finally {
    database.close();
  }
}
