// SPDX-License-Identifier: AGPL-3.0-only
// Required before the startup snapshot's bundle loads (`node --require`), by SnapshotEntry.test.ts: writes one JSON
// line to standard error for each read, while the bundle loads, of what a snapshot would keep as it was when it was
// built rather than as it is when a command runs: the environment, files, the working folder, the home and
// temporary folders, the user, the host, the time, random values, the process's arguments, id and standard streams, Intl's
// default locale; and for each timer, listener or handle the bundle starts. Each line names the read and the
// bundle's line that made it. Reads the bundle makes once it has loaded are not written.
"use strict"
const fs = require("node:fs")
const { writeSync } = fs
const os = require("node:os")
const crypto = require("node:crypto")
const { performance } = require("node:perf_hooks")

let loading = true
const bundle = /snapshot\.cjs:(\d+):\d+/
const report = (what) => {
  if (!loading) return
  const stack = new Error().stack ?? ""
  const at = stack.split("\n").map((line) => bundle.exec(line)).find((match) => match !== null)
  // Node's own reads as it loads the bundle, before any of its code runs, are not the bundle's.
  if (at === undefined) return
  writeSync(2, `${JSON.stringify({ read: what, line: Number(at[1]) })}\n`)
}

const realEnv = process.env
process.env = new Proxy(realEnv, {
  get: (target, key) => {
    if (typeof key === "string") report(`process.env.${key}`)
    return Reflect.get(target, key)
  },
  has: (target, key) => {
    if (typeof key === "string") report(`process.env.${key}`)
    return Reflect.has(target, key)
  },
  ownKeys: (target) => {
    report("process.env (its names)")
    return Reflect.ownKeys(target)
  }
})

const wrap = (owner, name, label) => {
  const real = owner[name]
  if (typeof real !== "function") return
  Object.defineProperty(owner, name, {
    configurable: true,
    writable: true,
    value: function(...args) {
      report(label)
      return Reflect.apply(real, this, args)
    }
  })
}
wrap(process, "cwd", "process.cwd()")
wrap(process, "hrtime", "process.hrtime()")
wrap(process.hrtime, "bigint", "process.hrtime.bigint()")
wrap(process, "umask", "process.umask()")
wrap(process, "getuid", "process.getuid()")
wrap(process, "geteuid", "process.geteuid()")
wrap(process, "getgid", "process.getgid()")
wrap(process, "uptime", "process.uptime()")
wrap(process, "memoryUsage", "process.memoryUsage()")
wrap(process, "cpuUsage", "process.cpuUsage()")
for (const name of ["on", "once", "addListener", "prependListener", "prependOnceListener"]) {
  wrap(process, name, `process.${name}()`)
}
for (
  const name of [
    "homedir",
    "tmpdir",
    "hostname",
    "userInfo",
    "networkInterfaces",
    "cpus",
    "uptime",
    "loadavg",
    "freemem"
  ]
) {
  wrap(os, name, `os.${name}()`)
}
for (
  const name of [
    "readFileSync",
    "openSync",
    "statSync",
    "lstatSync",
    "existsSync",
    "readdirSync",
    "accessSync",
    "realpathSync"
  ]
) {
  wrap(fs, name, `fs.${name}()`)
}
// A file read through a `require` of its own, as `createRequire(import.meta.url)("../package.json")`; Node's own
// modules are none.
{
  const Module = require("node:module")
  const real = Reflect.get(Module.prototype, "require")
  Module.prototype.require = function(id) {
    if (!Module.isBuiltin(id)) report(`require(${JSON.stringify(id)})`)
    return Reflect.apply(real, this, [id])
  }
}
wrap(Date, "now", "Date.now()")
wrap(performance, "now", "performance.now()")
wrap(Math, "random", "Math.random()")
for (const name of ["randomUUID", "randomBytes", "randomInt", "randomFillSync"]) {
  wrap(crypto, name, `crypto.${name}()`)
}
wrap(globalThis.crypto, "randomUUID", "crypto.randomUUID()")
wrap(globalThis.crypto, "getRandomValues", "crypto.getRandomValues()")
for (const name of ["setTimeout", "setInterval", "setImmediate", "queueMicrotask"]) {
  wrap(globalThis, name, `${name}()`)
}

const RealDate = Date
globalThis.Date = new Proxy(RealDate, {
  construct: (target, args) => {
    if (args.length === 0) report("new Date()")
    return Reflect.construct(target, args)
  },
  apply: (target, self, args) => {
    report("Date()")
    return Reflect.apply(target, self, args)
  }
})

for (const name of ["argv", "execArgv", "pid", "ppid", "title"]) {
  const value = process[name]
  Object.defineProperty(process, name, {
    configurable: true,
    enumerable: true,
    get: () => {
      report(`process.${name}`)
      return value
    }
  })
}
for (const stream of ["stdin", "stdout", "stderr"]) {
  const descriptor = Object.getOwnPropertyDescriptor(process, stream)
  if (descriptor === undefined) continue
  Object.defineProperty(process, stream, {
    configurable: true,
    enumerable: descriptor.enumerable,
    get: () => {
      report(`process.${stream}`)
      return descriptor.get === undefined ? descriptor.value : descriptor.get.call(process)
    }
  })
}

// An Intl object made with no locale takes the default one, which the environment sets.
for (
  const name of [
    "Collator",
    "DateTimeFormat",
    "DisplayNames",
    "ListFormat",
    "NumberFormat",
    "PluralRules",
    "RelativeTimeFormat",
    "Segmenter"
  ]
) {
  const Real = Intl[name]
  if (Real === undefined) continue
  Intl[name] = new Proxy(Real, {
    construct: (target, args) => {
      if (args[0] === undefined) report(`new Intl.${name}() with the default locale`)
      return Reflect.construct(target, args)
    }
  })
}

// The bundle has loaded once Node runs the first thing queued after it; nothing the bundle queues runs before.
const realSetImmediate = globalThis.setImmediate
process.nextTick(() => realSetImmediate(() => (loading = false)))
