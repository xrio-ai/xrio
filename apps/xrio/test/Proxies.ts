// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll } from "@effect/vitest"
import { Effect } from "effect"

/**
 * The variables a runtime's `fetch` reads a proxy from, and its exemptions,
 * which the SDK's clients read from the process: given no key, a client
 * refuses to send a key file's key where a proxy could carry it.
 */
const proxyVariables = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy"
]

/** The process without proxy variables. */
const clearProxyVariables = () => {
  for (const name of proxyVariables) delete process.env[name]
}

/**
 * Runs the calling file's cases without the process's proxy variables, and
 * gives them back after: so that a developer's own proxy does not change
 * what the cases do.
 */
export const withoutShellProxies = () => {
  const shells = new Map(proxyVariables.map((name) => [name, process.env[name]]))
  beforeAll(clearProxyVariables)
  afterAll(() => {
    for (const [name, value] of shells) if (value !== undefined) process.env[name] = value
  })
}

/** The process's proxy variables set to `env` alone while the scope runs, and none after it. */
export const withProxyEnv = (env: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      clearProxyVariables()
      Object.assign(process.env, env)
    }),
    () => Effect.sync(clearProxyVariables)
  )
