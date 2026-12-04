// SPDX-License-Identifier: MIT
/**
 * What a client is made with, and the checks of it: the Engine's URL, and
 * the key it sends, given or read from a local Engine's key file.
 *
 * @module
 */
import { Effect, Redacted, Schema } from "effect"
import { EngineKey, engineKeyForm } from "xrio-contract"
import { InvalidOptions, KeyUnavailable } from "./ClientError.ts"

/** How a client reaches an Engine, and the key it sends. */
export interface Options {
  /** The Engine's URL, as `xrio serve` writes it once it listens, such as `http://127.0.0.1:41823`. */
  readonly url: string | URL
  /**
   * The key sent with every request, as `Authorization: Bearer <key>`, such
   * as a server's API key: an Engine's key, in the contract's one form for
   * every key an Engine takes (`EngineKey`). A key outside it fails with
   * `InvalidOptions` before anything is sent. When it is not given, the
   * client reads the key in the key file of `stateDirectory`, which a local
   * Engine writes as it starts, for a URL on this machine's loopback alone,
   * and only when no proxy variable that the runtime's `fetch` may use,
   * `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY` in either case, could carry
   * the request: every `NO_PROXY` and `no_proxy` that is set must name the
   * host or `*`. So a local Engine's key is never sent off the machine.
   */
  readonly key?: string | Redacted.Redacted
  /**
   * The state directory whose key file is read when no `key` is given: by
   * default the one `XRIO_STATE_DIRECTORY` names, or else the system's own,
   * `xrio` in `~/Library/Application Support` on macOS, `xrio\State` in
   * `LOCALAPPDATA` or in `AppData\Local` in the profile's folder on
   * Windows, and `xrio` in `XDG_DATA_HOME` or `~/.local/share` elsewhere,
   * found as `xrio serve` finds its own. One the Engine would not take, that is an empty one or
   * one holding a NUL character, U+FFFD or an unpaired surrogate, fails
   * with `InvalidOptions`; a relative one is read from the client's working
   * directory.
   */
  readonly stateDirectory?: string
}

const isEngineKey = Schema.is(EngineKey)

/** Whether `host`, as a URL's `hostname` gives it, is this machine's loopback: `localhost`, 127.0.0.0/8 or `::1`. */
const isLoopback = (host: string): boolean =>
  host === "localhost" || host === "[::1]" || /^127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host)

/**
 * The Engine's URL as the client sends to it, without a trailing slash, or
 * why it cannot be used: one that is not `http` or `https`, or that holds a
 * user name, a password, a query or a fragment, an empty one included, which
 * no request to an Engine has, an error naming the URL would show, and a
 * request's path would be put after.
 */
const engineUrl = (url: string | URL) => {
  const parsed = URL.parse(String(url))
  if (parsed === null) return Effect.fail(new InvalidOptions({ reason: "the URL is not one" }))
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return Effect.fail(new InvalidOptions({ reason: `the URL's scheme is ${parsed.protocol}, not http: or https:` }))
  }
  const written = String(url)
  if (parsed.username !== "" || parsed.password !== "" || written.includes("?") || written.includes("#")) {
    return Effect.fail(
      new InvalidOptions({
        reason: "the URL holds a user name, a password, a query or a fragment, which no Engine's has"
      })
    )
  }
  return Effect.succeed({ base: parsed.href.replace(/\/+$/, ""), host: parsed.hostname })
}

/**
 * The key a client sends: the one given, which must be in the form of an
 * Engine's key, or else the one in the key file, which is a local Engine's,
 * and so is sent only to a URL on this machine's loopback, and only when no
 * proxy may carry requests there (`proxyFor`): a key file's key never leaves
 * the machine unless a program gives it as `key`. The key file's module, and
 * the Node modules it reads with, are loaded only then, so that a client
 * given its key loads nothing of Node's.
 */
const keyOf = Effect.fn("Options.keyOf")(function*(options: Options, host: string) {
  if (options.key !== undefined) {
    const key = Redacted.isRedacted(options.key) ? options.key : Redacted.make(options.key)
    if (!isEngineKey(Redacted.value(key))) {
      return yield* new InvalidOptions({
        reason: `the key is not in the form of an Engine's key, which is ${engineKeyForm}`
      })
    }
    return key
  }
  const KeyFile = yield* Effect.promise(() => import("./KeyFile.ts"))
  const refuse = (reason: string) =>
    Effect.flatMap(KeyFile.pathOf(options.stateDirectory), (path) => Effect.fail(new KeyUnavailable({ path, reason })))
  if (!isLoopback(host)) {
    return yield* refuse(
      `it holds a local Engine's key, which is sent only to this machine's loopback, and ${host} is not on it: `
        + "give a server's API key as the client's key"
    )
  }
  const proxy = proxyFor(host)
  if (proxy !== undefined) {
    return yield* refuse(
      `it holds a local Engine's key, and ${proxy} names a proxy a runtime may send requests to ${host} through, `
        + "which NO_PROXY does not keep from it: name the host in NO_PROXY, or give the key as the client's key"
    )
  }
  return yield* KeyFile.read(options.stateDirectory)
})

/** The variables that name a proxy, in the spellings runtimes read. */
const proxyVariables = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const

/**
 * The variable that names a proxy a runtime's `fetch` may send a request to
 * `host` through, read from the process's own environment, which is what
 * `fetch` reads, whatever `ConfigProvider` the program gives: or nothing
 * when none is set, or when every exemption list that is set, `NO_PROXY` and
 * `no_proxy`, keeps `host` from it, by `*` or by naming the host itself, with
 * or without the brackets of an IPv6 address. Every one that is set must,
 * since runtimes differ in which of the two they read first. Node's `fetch`
 * uses such a proxy when it is told to, and Bun's and Deno's by default, so a
 * key file's key, which must not leave the machine, is not sent where one
 * may apply. A runtime's proxy settings of other kinds than these variables
 * are not seen.
 */
const proxyFor = (host: string): string | undefined => {
  const env = globalThis.process?.env ?? {}
  const set = (name: string) => {
    const value = env[name]
    return value !== undefined && value.trim() !== "" ? value : undefined
  }
  const named = proxyVariables.find((name) => set(name) !== undefined)
  if (named === undefined) return undefined
  const bare = host.replace(/^\[|\]$/g, "")
  const exempts = (list: string) =>
    list.split(/[\s,]+/).some((entry) => entry === "*" || (entry !== "" && entry.replace(/^\[|\]$/g, "") === bare))
  const lists = ["NO_PROXY", "no_proxy"].flatMap((name) => {
    const list = set(name)
    return list === undefined ? [] : [list]
  })
  return lists.length > 0 && lists.every(exempts) ? undefined : named
}

/**
 * The options checked, and the key the client sends: the Engine's URL as the
 * client sends to it (`engineUrl`), and the key (`keyOf`). A URL, a key or a
 * state directory that cannot be used, or a state directory that cannot be
 * found, fails with `InvalidOptions`; a key file that cannot be
 * read, holds no key, or would be sent off the machine, with `KeyUnavailable`.
 */
export const checked = Effect.fn("Options.checked")(function*(options: Options) {
  const { base, host } = yield* engineUrl(options.url)
  return { base, key: yield* keyOf(options, host) }
})
