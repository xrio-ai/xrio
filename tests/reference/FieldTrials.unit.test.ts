// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { readFileSync } from "node:fs"
import { featureParameter, fieldTrialMilestone, fieldTrialSwitches } from "./FieldTrials.ts"

/** The `--enable-features` list's features, each with its parameters decoded. */
const enabled = () => {
  const list = fieldTrialSwitches.find((value) => value.startsWith("--enable-features="))
  assert.isDefined(list)
  return new Map(
    list.slice("--enable-features=".length).split(",").map((feature) => {
      const [name = "", parameters] = feature.split(":")
      const [key, value] = parameters === undefined ? [] : parameters.split("/")
      return [name, key === undefined || value === undefined ? undefined : { key, value: decodeURIComponent(value) }]
    })
  )
}

describe("FieldTrials", () => {
  it("escapes the characters Chromium separates feature parameters by", () => {
    assert.strictEqual(featureParameter("https://a.b,c%"), "https%3A%2F%2Fa%2Eb%2Cc%25")
    assert.strictEqual(featureParameter("plain-host"), "plain-host")
  })

  it("gives one switch of each list, since Chromium keeps only the last", () => {
    assert.deepStrictEqual(fieldTrialSwitches.map((value) => value.split("=")[0]), [
      "--disable-features",
      "--enable-features"
    ])
  })

  it("lists every host and origin, the harness's fixture host among the hosts", () => {
    const features = enabled()
    const hosts = features.get("DeprecateUnloadByAllowList")
    assert.strictEqual(hosts?.key, "allowlist")
    assert.lengthOf(hosts?.value.split(",") ?? [], 64)
    assert.include(hosts?.value.split(",") ?? [], "127.0.0.1")
    const origins = features.get("RestrictBackgroundFetchFromServiceWorker")
    assert.strictEqual(origins?.key, "allowlist")
    assert.lengthOf(origins?.value.split(",") ?? [], 18)
    assert.isTrue(origins?.value.split(",").every((origin) => origin.startsWith("https://")))
  })

  it("lists the same hosts and origins as the state Xrio Browser registers itself", () => {
    const source = readFileSync(new URL("../../browser/xrio/browser/field_trial_state.cc", import.meta.url), "utf8")
    // A C++ constant spelled as adjacent string literals, joined.
    const constant = (name: string) => {
      const body = new RegExp(`constexpr char ${name}\\[\\] =([^;]*);`).exec(source)?.[1]
      assert.isDefined(body, name)
      return [...body.matchAll(/"([^"]*)"/g)].map(([, part]) => part).join("")
    }
    const features = enabled()
    assert.strictEqual(constant("kUnloadHosts"), features.get("DeprecateUnloadByAllowList")?.value)
    assert.strictEqual(
      constant("kBackgroundFetchOrigins"),
      features.get("RestrictBackgroundFetchFromServiceWorker")?.value
    )
  })

  it("belongs to the pinned Chromium's milestone, so that a rebase chooses it again", () => {
    const version = readFileSync(new URL("../../browser/chromium_version.txt", import.meta.url), "utf8").trim()
    assert.strictEqual(version.split(".")[0], String(fieldTrialMilestone))
  })
})
