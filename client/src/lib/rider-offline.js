import { api, ApiError } from "./api";

const DB_NAME = "digitrans-rider-outbox",
  DB_VERSION = 1,
  STORE = "mutations";
let replaying = false;
const openDb = () =>
  new Promise((resolve, reject) => {
    if (!("indexedDB" in globalThis))
      return reject(new Error("Offline storage is unavailable."));
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE))
        request.result.createObjectStore(STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
async function transact(mode, operation) {
  const database = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = database.transaction(STORE, mode),
        store = tx.objectStore(STORE);
      operation(store, resolve, reject);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    database.close();
  }
}
const put = (item) =>
  transact("readwrite", (store, resolve, reject) => {
    const request = store.put(item);
    request.onsuccess = () => resolve(item);
    request.onerror = () => reject(request.error);
  });
const remove = (id) =>
  transact("readwrite", (store, resolve, reject) => {
    const request = store.delete(id);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
const all = () =>
  transact("readonly", (store, resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () =>
      resolve([...request.result].sort((a, b) => a.createdAt - b.createdAt));
    request.onerror = () => reject(request.error);
  });

export async function sendRiderStatus(
  deliveryId,
  status,
  notes = "Rider status update",
) {
  const id = crypto.randomUUID(),
    mutation = { id, deliveryId, status, notes, createdAt: Date.now() },
    body = { status, notes, idempotencyKey: id };
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    await put(mutation);
    return { queued: true, status };
  }
  try {
    return await api(`/rider/jobs/${deliveryId}/status`, {
      method: "POST",
      body,
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) {
      await put(mutation);
      return { queued: true, status };
    }
    throw error;
  }
}
export async function replayRiderOutbox() {
  if (replaying || (typeof navigator !== "undefined" && !navigator.onLine))
    return { replayed: 0 };
  replaying = true;
  let replayed = 0;
  try {
    for (const mutation of await all()) {
      try {
        await api(`/rider/jobs/${mutation.deliveryId}/status`, {
          method: "POST",
          body: {
            status: mutation.status,
            notes: mutation.notes,
            idempotencyKey: mutation.id,
          },
        });
        await remove(mutation.id);
        replayed++;
      } catch (error) {
        if (
          error instanceof ApiError &&
          [400, 403, 404, 409].includes(error.status)
        ) {
          await remove(mutation.id);
          globalThis.dispatchEvent?.(
            new CustomEvent("digitrans:rider-sync-conflict", {
              detail: { mutation, message: error.message },
            }),
          );
          continue;
        }
        break;
      }
    }
    if (replayed)
      globalThis.dispatchEvent?.(
        new CustomEvent("digitrans:rider-sync-complete", {
          detail: { replayed },
        }),
      );
    return { replayed };
  } finally {
    replaying = false;
  }
}
export function startRiderOfflineReplay() {
  if (typeof window === "undefined") return () => {};
  const replay = () => replayRiderOutbox().catch(() => {});
  window.addEventListener("online", replay);
  replay();
  return () => window.removeEventListener("online", replay);
}
