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
  },
  async writeState(marker) {
    localStorage.setItem('marker', marker);
    sessionStorage.setItem('marker', marker);
    document.cookie = 'marker=' + marker + '; SameSite=Strict; Path=/';
    await transaction('readwrite', store => store.put(marker, 'marker'));
    await (await caches.open('storage-probe')).put('/marker', new Response(marker));
    const root = await navigator.storage.getDirectory();
    const file = await root.getFileHandle('marker', { create: true });
    const writer = await file.createWritable();
    await writer.write(marker);
    await writer.close();
    return true;
  },
  async readState() {
    const cached = await (await caches.open('storage-probe')).match('/marker');
    const root = await navigator.storage.getDirectory();
    let file = null;
    try {
      file = await (await (await root.getFileHandle('marker')).getFile()).text();
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
    return {
      local: localStorage.getItem('marker'),
      session: sessionStorage.getItem('marker'),
      cookie: document.cookie.split('; ').find(value => value.startsWith('marker='))?.slice(7) ?? null,
      indexedDB: (await transaction('readonly', store => store.get('marker'))) ?? null,
      cache: cached === undefined ? null : await cached.text(),
      file
    };
  },
  synchronousFile() {
    return new Promise((resolve, reject) => {
      const worker = new Worker('/opfs.js');
      const finish = operation => { worker.terminate(); operation(); };
      worker.onmessage = event => finish(() => event.data.error === undefined
        ? resolve(event.data) : reject(new Error(event.data.error)));
      worker.onerror = event => finish(() => reject(new Error(event.message)));
    });
  }
};
</script>`

const worker = `(async () => {
  const root = await navigator.storage.getDirectory();
  const file = await (await root.getFileHandle('synchronous', { create: true })).createSyncAccessHandle();
  try {
    const expected = new Uint8Array(1048576).fill(93);
    const start = performance.now();
    const written = file.write(expected, { at: 0 });
    file.flush();
    const actual = new Uint8Array(expected.length);
    const read = file.read(actual, { at: 0 });
    postMessage({ written, read, mismatches: actual.reduce((count, byte) => count + (byte !== 93), 0),
      milliseconds: performance.now() - start });
  } finally {
    file.close();
  }
})().catch(error => postMessage({ error: error.name + ': ' + error.message }));`

// Keep the source below Chromium's streaming threshold so the compile trace
// reports whether V8 consumed generated code instead of only network metadata.
const code = Array.from({ length: 128 }, (_, index) => `function value${index}() { return ${index}; }`).join("\n")
  + `\nwindow.compiledResult = ${Array.from({ length: 128 }, (_, index) => `value${index}()`).join(" + ")};`

/** Serves bounded storage operations on an owned loopback page until the scope closes. */
export const serve = Effect.fn("StorageSite.serve")(function*() {
  const server = createServer((request, response) => {
    if (request.url === "/code") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        .end("<!doctype html><script src=\"/code.js\"></script>")
      return
    }
    if (request.url === "/code.js") {
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "public, max-age=3600" }).end(code)
      return
    }
    if (request.url === "/opfs.js") {
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(worker)
      return
    }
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
  const origin = `http://127.0.0.1:${port}`
  return { url: `${origin}/`, origin }
})
