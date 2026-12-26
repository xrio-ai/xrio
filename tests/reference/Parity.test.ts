// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { allowed } from "./Allowed.ts"
import { comparableVersions, readReference, readXrio } from "./Browsers.ts"
import { compare, flatten, passes } from "./Compare.ts"
import { serve } from "./Fixture.ts"
import { expectedBrands, languagesCovers, personaCovers, presentsWindows } from "./Persona.ts"
import { versions } from "./ReferenceVersion.ts"
import * as Report from "./Report.ts"
import { expectedRevalidation } from "./Revalidation.ts"
import { checkIsolated } from "./Setup.ts"

// What a page reads does not depend on the route, so the pass through the
// upstream proxy compares what servers, the proxy and TLS saw.
const network = (path: string) => !path.startsWith("page.") && !path.startsWith("detectors.")

layer(NodeServices.layer, { excludeTestServices: true })("the parity harness", (it) => {
  it.effect(
    "finds nothing a page or server sees that tells Xrio Browser from Chrome of the same version, but what it allows",
    () =>
      Effect.gen(function*() {
        yield* checkIsolated()
        const fixture = yield* serve()
        // One at a time, so that no browser's work slows another's.
        const direct = {
          xrio: yield* readXrio(fixture, "xrio", "Direct"),
          headful: yield* readReference(fixture, "headful", { headless: false, context: "regular", route: "Direct" }),
          headless: yield* readReference(fixture, "headless", { headless: true, context: "regular", route: "Direct" }),
          offTheRecord: yield* readReference(fixture, "offTheRecord", {
            headless: false,
            context: "offTheRecord",
            route: "Direct"
          }),
          withoutInfobar: yield* readReference(fixture, "without-infobar", {
            headless: true,
            context: "regular",
            route: "Direct",
            withoutInfobar: true
          })
        }
        const proxiedHeadful = yield* readReference(fixture, "headful-proxied", {
          headless: false,
          context: "regular",
          route: "ProxySource"
        })
        const proxiedWithoutInfobar = yield* readReference(fixture, "without-infobar-proxied", {
          headless: true,
          context: "regular",
          route: "ProxySource",
          withoutInfobar: true
        })
        // Without the references that only label differences, which this pass does not run.
        const proxied = {
          xrio: yield* readXrio(fixture, "xrio-proxied", "ProxySource"),
          headful: proxiedHeadful,
          withoutInfobar: proxiedWithoutInfobar
        }
        // A Windows Persona Session, made as production Sessions are, against
        // the Direct references, on what a Persona must not change.
        const persona = { ...direct, xrio: yield* readXrio(fixture, "xrio-persona", "Direct", windowsSession) }
        assert.isTrue(presentsWindows(flatten(persona.xrio)), "The Persona Session does not present Windows")
        // The Persona Session's languages against a regular profile that
        // prefers the same ones, and an off-the-record one, which may rewrite
        // them.
        const languages = windowsSession(persona.xrio.version).languages ?? []
        const preferring = yield* readReference(fixture, "headful-languages", {
          headless: false,
          context: "regular",
          route: "Direct",
          languages
        })
        const languagesPass = {
          xrio: persona.xrio,
          headful: preferring,
          offTheRecord: yield* readReference(fixture, "offTheRecord-languages", {
            headless: false,
            context: "offTheRecord",
            route: "Direct",
            languages
          }),
          // No path this pass compares is one the harness decides.
          withoutInfobar: preferring
        }
        yield* comparableVersions(
          [["xrio", direct.xrio], ["xrio-proxied", proxied.xrio], ["xrio-persona", persona.xrio]],
          [
            ["headful", direct.headful],
            ["headless", direct.headless],
            ["offTheRecord", direct.offTheRecord],
            ["without-infobar", direct.withoutInfobar],
            ["headful-proxied", proxied.headful],
            ["without-infobar-proxied", proxied.withoutInfobar],
            ["headful-languages", preferring],
            ["offTheRecord-languages", languagesPass.offTheRecord]
          ],
          yield* versions()
        )
        const results: ReadonlyArray<Report.Pass> = [
          {
            name: "Direct",
            comparison: compare(direct, allowed, () => true, expectedRevalidation(direct.headful)),
            readings: direct
          },
          {
            name: "Through a Proxy Source",
            comparison: compare(proxied, allowed, network, expectedRevalidation(proxied.headful)),
            readings: proxied
          },
          {
            name: "With a Windows Persona",
            comparison: compare(
              persona,
              allowed,
              personaCovers,
              new Map([
                ...expectedBrands(persona.xrio, persona.xrio.version),
                ...expectedRevalidation(persona.headful)
              ])
            ),
            readings: persona
          },
          {
            name: "With a Windows Persona's languages",
            comparison: compare(languagesPass, allowed, languagesCovers),
            readings: languagesPass
          }
        ]
        const directory = yield* Report.write(results)
        for (const { comparison, name } of results) {
          const unexplained = comparison.differences.filter((difference) => difference.allowed === undefined)
          assert.isTrue(
            passes(comparison),
            `${name}: ${unexplained.length} differences are not allowed and ${comparison.stale.length} allowed differences are stale; the report is in ${directory}: ${
              unexplained.slice(0, 20).map((difference) => difference.path).join(", ")
            }`
          )
        }
      }),
    { timeout: 600_000 }
  )
})
