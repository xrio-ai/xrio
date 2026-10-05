// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { createServer } from "node:http"

class StorageFixtureError extends Schema.TaggedError<StorageFixtureError>()("StorageFixtureError", {
  message: Schema.String
}) {}

const page = `<!doctype html><script>
const database = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('storage-probe', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('values');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(new DOMException('database blocked', 'InvalidStateError'));
});
// A request can finish before its transaction commits. Reload only after commit.
const transaction = async (mode, operation) => {
  const opened = await database();
  try {
    return await new Promise((resolve, reject) => {
      const pending = opened.transaction('values', mode);
      let value;
      pending.oncomplete = () => resolve(value);
      pending.onerror = () => reject(pending.error);
      pending.onabort = () => reject(pending.error);
      const request = operation(pending.objectStore('values'));
      request.onsuccess = () => { value = request.result; };
    });
  } finally {
    opened.close();
  }
};
window.storage = {
  async writeBlob() {
    await transaction('readwrite', store =>
      store.put(new Blob([new Uint8Array(1048576).fill(165)]), 'blob'));
    return true;
  },
  async readBlob() {
    const blob = await transaction('readonly', store => store.get('blob'));
    if (blob === undefined) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return {
      size: bytes.length,
      sum: bytes.reduce((sum, byte) => sum + byte, 0),
      mismatches: bytes.reduce((count, byte) => count + (byte !== 165), 0)
    };
  },
  async corruptBlob() {
    const blob = await transaction('readonly', store => store.get('blob'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    bytes[0] = 164;
    bytes[bytes.length - 1] = 166;
    await transaction('readwrite', store => store.put(new Blob([bytes]), 'blob'));
    return true;
  }
};
</script>`

/** Serves bounded storage operations on an owned loopback page until the scope closes. */
export const serve = Effect.fn("StorageSite.serve")(function*() {
  const server = createServer((request, response) => {
    if (request.url !== "/") {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(page)
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number, StorageFixtureError>((resume) => {
      server.once("error", (error) => resume(Effect.fail(new StorageFixtureError({ message: error.message }))))
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new StorageFixtureError({ message: "The storage fixture has no listening port" }))
            : Effect.succeed(address.port)
        )
      })
      return Effect.sync(() => server.close())
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  return { url: `http://127.0.0.1:${port}/` }
})
