// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Storage } from "@xrio-dev/engine"
import { openedStateDirectory } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem, Redacted } from "effect"
import { randomBytes } from "node:crypto"
import { join, resolve } from "node:path"
import { engineKeyForm, makeEngineKey } from "xrio-contract"
import * as EngineRecord from "../src/EngineRecord.ts"
import { engineRunning, engineUnavailable, usageError } from "../src/ExitCode.ts"
import * as KeyFile from "../src/KeyFile.ts"
import { fileProblem, printableLine, sentence } from "../src/Output.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"
import { xrio } from "./Xrio.ts"

// A browser that does not exist, by a path absolute on this system, on Windows on the current drive, which these
// commands reach only in the Engine's start, which it makes fail.
const noBrowser = ["--browser", resolve("/nonexistent/xrio-browser")]

/**
 * A folder name that the cleaning of URL secrets reads, with the path before
 * it, as a URL whose fragment, from a later `#`, runs to the end of the line:
 * by its colon; or on Windows, which allows none in a name, by the drive's.
 */
const readsAsScheme = process.platform === "win32" ? "archive-2026" : "archive:2026"

/**
 * Whether this system reads a `..` in an ordinary path by the path's text,
 * before any folder is looked for: Windows' reading, for a path not in the
 * extended form `\\?\`.
 */
const readsUpByText = process.platform === "win32"

describe("xrio serve, refusing what it can before anything starts", () => {
  it.effect("refuses an address off loopback with no server's key, naming where to give one, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
        for (const unset of [undefined, ""]) {
          const env = { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: unset }
          for (
            const ran of [
              yield* xrio(["serve", ...noBrowser, "--host", host], { env }),
              yield* xrio(["serve", ...noBrowser], { env: { ...env, XRIO_HOST: host } })
            ]
          ) {
            assert.strictEqual(ran.code, usageError, host)
            assert.strictEqual(ran.stdout, "")
            assert.include(ran.stderr, `--host ${host} is not an IP address of this machine's loopback interface`)
            assert.include(ran.stderr, "in the variable XRIO_API_KEY, never a flag")
          }
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("takes no notice of XRIO_WIDEVINE_DOWNLOAD while widevineShips is off, run from its source", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // Every setting taken, and a state directory that is a file, which ends the start after the point where a serve
      // that took the variable reads it, and before anything listens: a serve that read it would refuse `maybe` there,
      // before it asked anything of an update server, with that reason.
      const notAFolder = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      yield* fileSystem.writeFileString(notAFolder, "")
      const ran = yield* xrio(["serve", ...noBrowser], {
        env: { XRIO_STATE_DIRECTORY: notAFolder, XRIO_WIDEVINE_DOWNLOAD: "maybe" }
      })
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      assert.include(ran.stderr, "it is not a folder; --state-directory names where to keep it")
      assert.notInclude(ran.stderr, "XRIO_WIDEVINE_DOWNLOAD")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a browser named alone that no folder holds with code 2, as xrio fetch does, naming it", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const env = { XRIO_STATE_DIRECTORY: stateDirectory }
      for (
        const args of [["serve", "--browser", "xrio-missing-browser"], [
          "fetch",
          "https://example.com/",
          "--browser",
          "xrio-missing-browser"
        ]]
      ) {
        const ran = yield* xrio(args, { env })
        assert.strictEqual(ran.code, usageError, `${args[0]}: ${ran.stderr}`)
        assert.include(ran.stderr, "The browser xrio-missing-browser is in none of PATH's folders", args[0])
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a server's key that is the key file's own before anything starts, and takes another", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // Made as an Engine makes it, so that it is private, and on Windows passes its access list on to the key file.
      const stateDirectory = yield* openedStateDirectory
      const key = Redacted.value(yield* KeyFile.ensure(stateDirectory))
      const lock = join(stateDirectory, EngineRecord.lockFileName)
      const same = yield* xrio(["serve", ...noBrowser], {
        env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key }
      })
      assert.strictEqual(same.code, usageError, same.stderr)
      assert.strictEqual(same.stdout, "")
      assert.include(same.stderr, "XRIO_API_KEY cannot be used: it is the key in the state directory's key file")
      assert.notInclude(`${same.stdout}${same.stderr}`, key)
      // Nothing started: the state directory was not held.
      assert.isFalse(yield* fileSystem.exists(lock))
      // Another key goes past this check, and the start holds the state directory, which makes its lock file.
      const other = yield* xrio(["serve", ...noBrowser], {
        env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: Redacted.value(makeEngineKey()) }
      })
      assert.notInclude(other.stderr, "it is the key in the state directory's key file")
      assert.isTrue(yield* fileSystem.exists(lock), other.stderr)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("reads the key file where Storage resolves the state directory, a .. after a link included", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      // `link/../state` names `x/state`, as Linux and macOS resolve it, and `state` beside `link` as its text reads,
      // which is how Windows reads it.
      yield* fileSystem.makeDirectory(join(folder, "x", "y"), { recursive: true })
      yield* fileSystem.symlink(join(folder, "x", "y"), join(folder, "link"))
      const [resolved, textual] = readsUpByText
        ? [join(folder, "state"), join(folder, "x", "state")]
        : [join(folder, "x", "state"), join(folder, "state")]
      // Each made as an Engine makes it, so that it is private, and on Windows passes its access list on to its key file.
      yield* Storage.openStateDirectory(resolved)
      const key = Redacted.value(yield* KeyFile.ensure(resolved))
      const ran = yield* xrio(["serve", ...noBrowser], {
        env: { XRIO_STATE_DIRECTORY: `${folder}/link/../state`, XRIO_API_KEY: key }
      })
      assert.strictEqual(ran.code, usageError, ran.stderr)
      assert.include(ran.stderr, "XRIO_API_KEY cannot be used: it is the key in the state directory's key file")
      assert.isFalse(yield* fileSystem.exists(join(resolved, EngineRecord.lockFileName)))
      // A key file in the other folder, which is no state directory of this start, refuses nothing.
      yield* Storage.openStateDirectory(textual)
      const other = Redacted.value(yield* KeyFile.ensure(textual))
      const past = yield* xrio(["serve", ...noBrowser], {
        env: { XRIO_STATE_DIRECTORY: `${folder}/link/../state`, XRIO_API_KEY: other }
      })
      assert.notInclude(past.stderr, "it is the key in the state directory's key file")
      assert.isTrue(yield* fileSystem.exists(join(resolved, EngineRecord.lockFileName)), past.stderr)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a host that is no IP address, with a server's key or without one, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const key = Redacted.value(makeEngineKey())
      for (const host of ["localhost", "rebound.example", "0.0.0.0.example", "[::1]"]) {
        for (
          const env of [
            { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key },
            { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: undefined }
          ]
        ) {
          for (
            const ran of [
              yield* xrio(["serve", ...noBrowser, "--host", host], { env }),
              yield* xrio(["serve", ...noBrowser], { env: { ...env, XRIO_HOST: host } })
            ]
          ) {
            assert.strictEqual(ran.code, usageError, host)
            assert.strictEqual(ran.stdout, "")
            assert.include(ran.stderr, `--host ${host} is not an IP address: the Engine listens on an IP address`)
            assert.notInclude(ran.stderr, "XRIO_API_KEY")
            assert.notInclude(ran.stderr, key)
          }
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a config file that sets cdpPort, which comes from its flag or variable alone, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      const stateDirectory = `${folder}/state`
      const configFile = join(folder, "xrio.yaml")
      // A file that would open the raw CDP endpoint on a free port, as one of an Engine's caller's could.
      yield* fileSystem.writeFileString(configFile, "cdpPort: 0\n")
      const ran = yield* xrio(["serve", ...noBrowser], {
        env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_CONFIG: configFile }
      })
      assert.strictEqual(ran.code, usageError, ran.stderr)
      assert.include(
        ran.stderr,
        "cdpPort is no setting of xrio's: the raw CDP endpoint's port comes from xrio serve's --cdp-port or "
          + "XRIO_CDP_PORT alone, never from a file"
      )
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps the reason and the hint of a refusal whose path reads as a URL with a fragment", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = join(yield* fileSystem.makeTempDirectoryScoped(), "states", readsAsScheme, "#2")
      yield* fileSystem.makeDirectory(folder, { recursive: true })
      // A state directory that is a file, which Storage refuses: its reason and the flag to use come after the path.
      const notAFolder = join(folder, "state")
      yield* fileSystem.writeFileString(notAFolder, "")
      const ran = yield* xrio(["serve", ...noBrowser], { env: { XRIO_STATE_DIRECTORY: notAFolder } })
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      assert.include(ran.stderr, "it is not a folder; --state-directory names where to keep it")
      // A config file there that sets cdpPort: the refusal says where the port goes now.
      const configFile = join(folder, "xrio.yaml")
      yield* fileSystem.writeFileString(configFile, "cdpPort: 0\n")
      const refused = yield* xrio(["serve", ...noBrowser], { env: { XRIO_CONFIG: configFile } })
      assert.strictEqual(refused.code, usageError, refused.stderr)
      assert.include(refused.stderr, "--cdp-port or XRIO_CDP_PORT alone, never from a file")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  // Windows reads the `..` by the path's text, so Storage has no folder to refuse going up from.
  it.effect.skipIf(readsUpByText)(
    "keeps the state directory's hint when Storage's reason quotes a path that reads as a URL",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // Written as a string, not joined, so that the `..` reaches Storage, which refuses to go up from a folder that
        // does not exist and names it again in its reason.
        const missing = `${yield* fileSystem.makeTempDirectoryScoped()}/missing/archive:2026/#2/../state`
        const ran = yield* xrio(["serve", ...noBrowser], { env: { XRIO_STATE_DIRECTORY: missing } })
        assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
        // The reason's own words after the quoted `#` go to `valueCut`'s cut of it, a limit of that function's; the hint
        // after the reason stays.
        assert.include(ran.stderr, "; --state-directory names where to keep it")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  )

  it.effect("keeps a config file's refusal of a key written as a URL whole, leaving out the URL's query", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      // A config file whose key is written as a URL with a query: the line still says it is no setting.
      const configFile = join(yield* fileSystem.makeTempDirectoryScoped(), "xrio.yaml")
      yield* fileSystem.writeFileString(configFile, "\"https://example.invalid/?token=example-secret\": 0\n")
      const refused = yield* xrio(["serve", ...noBrowser], { env: { XRIO_CONFIG: configFile } })
      assert.strictEqual(refused.code, usageError, refused.stderr)
      assert.include(refused.stderr, "is no setting of xrio's")
      assert.notInclude(refused.stderr, "example-secret")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a config file's key named like a member every object has as no setting, and nothing more", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const folder = yield* fileSystem.makeTempDirectoryScoped()
      for (const key of ["toString", "constructor", "hasOwnProperty"]) {
        const configFile = join(folder, `${key}.yaml`)
        yield* fileSystem.writeFileString(configFile, `${key}: 1\n`)
        const ran = yield* xrio(["serve", ...noBrowser], { env: { XRIO_CONFIG: configFile } })
        assert.strictEqual(ran.code, usageError, ran.stderr)
        assert.include(ran.stderr, `${key} is no setting of xrio's`)
        assert.notInclude(ran.stderr, "function")
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a server's key outside the key's form, writing none of it, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const outside = "SERVERKEYSECRET4471-not-in-the-form"
      for (const host of ["127.0.0.1", "0.0.0.0"]) {
        for (
          const ran of [
            yield* xrio(["serve", ...noBrowser, "--host", host], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: outside }
            }),
            yield* xrio(["serve", ...noBrowser], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: outside, XRIO_HOST: host }
            })
          ]
        ) {
          assert.strictEqual(ran.code, usageError, host)
          assert.include(
            ran.stderr,
            `XRIO_API_KEY cannot be used: it is not in the form of an Engine's key, ${engineKeyForm}`
          )
          assert.notInclude(`${ran.stdout}${ran.stderr}`, outside)
        }
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses the key off on an address off loopback, or with a server's key, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const key = Redacted.value(makeEngineKey())
      for (const host of ["0.0.0.0", "192.168.1.10"]) {
        for (
          const ran of [
            yield* xrio(["serve", ...noBrowser, "--host", host, "--no-authentication"], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: undefined }
            }),
            yield* xrio(["serve", ...noBrowser, "--host", host], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_NO_AUTHENTICATION: "true", XRIO_API_KEY: key }
            }),
            yield* xrio(["serve", ...noBrowser, "--no-authentication"], {
              env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: undefined, XRIO_HOST: host }
            })
          ]
        ) {
          assert.strictEqual(ran.code, usageError, host)
          assert.include(ran.stderr, `--no-authentication cannot be used with --host ${host}`)
          assert.notInclude(`${ran.stdout}${ran.stderr}`, key)
        }
      }
      // On loopback, the default, given by the flag and by the variable.
      for (
        const both of [
          yield* xrio(["serve", ...noBrowser, "--no-authentication"], {
            env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key }
          }),
          yield* xrio(["serve", ...noBrowser, "--no-authentication", "--host", "127.0.0.1"], {
            env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key }
          }),
          yield* xrio(["serve", ...noBrowser, "--no-authentication"], {
            env: { XRIO_STATE_DIRECTORY: stateDirectory, XRIO_API_KEY: key, XRIO_HOST: "127.0.0.1" }
          })
        ]
      ) {
        assert.strictEqual(both.code, usageError)
        assert.include(both.stderr, "--no-authentication and XRIO_API_KEY cannot both be given")
        assert.notInclude(`${both.stdout}${both.stderr}`, key)
      }
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a port that is not one", () =>
    Effect.gen(function*() {
      for (const port of ["-1", "65536", "1.5"]) {
        assert.strictEqual((yield* xrio(["serve", ...noBrowser, "--port", port])).code, usageError, port)
        assert.strictEqual((yield* xrio(["serve", ...noBrowser, "--cdp-port", port])).code, usageError, port)
        // The variable the flag falls back to, read and refused the same way, by its name.
        const fromVariable = yield* xrio(["serve", ...noBrowser], { env: { XRIO_CDP_PORT: port } })
        assert.strictEqual(fromVariable.code, usageError, `XRIO_CDP_PORT=${port}`)
        assert.include(fromVariable.stderr, "XRIO_CDP_PORT")
      }
    }))

  it.effect("refuses to start with no browser named, saying where to name one, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const ran = yield* xrio(["serve"], {
        env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: stateDirectory }
      })
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "--browser, XRIO_BROWSER_PATH or browser in xrio.yaml")
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live(
    "names an Engine that holds the state directory before refusing for no browser named, its damaged record too",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const stateDirectory = yield* openedStateDirectory
        const holder = yield* EngineRecordProcess.start(stateDirectory, "http://127.0.0.1:43517")
        assert.strictEqual(holder.line, "held")
        // With no key file, the first cannot be asked, and the line says why rather than that it does not answer.
        const noKey = yield* xrio(["serve"], {
          env: { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: stateDirectory }
        })
        assert.strictEqual(noKey.code, engineRunning, noKey.stderr)
        assert.include(
          noKey.stderr,
          printableLine(`, and the key file ${join(stateDirectory, KeyFile.fileName)} cannot be used: there is none`)
        )
        // Its key file, as an Engine writes one before it listens.
        yield* fileSystem.writeFileString(
          join(stateDirectory, KeyFile.fileName),
          `${randomBytes(32).toString("base64url")}\n`,
          { mode: 0o600 }
        )
        const env = { XRIO_BROWSER_PATH: undefined, XRIO_STATE_DIRECTORY: stateDirectory }
        const named = yield* xrio(["serve"], { env })
        assert.strictEqual(named.code, engineRunning, named.stderr)
        // Nothing answers at its record's URL, so the line does not name its process: it may be a killed Engine's.
        assert.include(named.stderr, "was not found running at its record's URL yet")
        assert.notInclude(named.stderr, `process ${holder.child.pid}`)
        // Nor does it say xrio stop stops it, which xrio stop, finding no answer either, will not.
        assert.notInclude(named.stderr, "xrio stop stops it")
        const recordFile = join(stateDirectory, EngineRecord.recordFileName)
        yield* fileSystem.writeFileString(recordFile, "{")
        const damaged = yield* xrio(["serve"], { env })
        assert.strictEqual(damaged.code, engineRunning, damaged.stderr)
        assert.include(
          damaged.stderr,
          printableLine(`the Engine's file ${recordFile} cannot be used: it does not read as the record of an Engine`)
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000
  )

  it.effect("names the stale record it cannot remove as the record, not the lock", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = yield* openedStateDirectory
      const recordFile = join(stateDirectory, EngineRecord.recordFileName)
      yield* fileSystem.makeDirectory(join(recordFile, "kept"), { recursive: true })
      const ran = yield* xrio(["serve", ...noBrowser], { env: { XRIO_STATE_DIRECTORY: stateDirectory } })
      assert.strictEqual(ran.code, engineUnavailable, ran.stderr)
      assert.include(
        ran.stderr,
        printableLine(
          `The Engine's file ${recordFile} cannot be used: it is a record a stopped Engine left, and cannot be removed`
        )
      )
      assert.notInclude(ran.stderr, "lock")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a setting that cannot be used, naming where it came from, and creates no state", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const stateDirectory = `${yield* fileSystem.makeTempDirectoryScoped()}/state`
      const ran = yield* xrio(["serve", ...noBrowser, "--site-max-in-flight", "0"], {
        env: { XRIO_STATE_DIRECTORY: stateDirectory }
      })
      assert.strictEqual(ran.code, usageError)
      assert.include(ran.stderr, "--site-max-in-flight")
      assert.isFalse(yield* fileSystem.exists(stateDirectory))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("xrio serve's refusals", () => {
  it("name the key file as given, which xrio escapes as it writes it", () => {
    assert.strictEqual(
      printableLine(
        sentence(fileProblem({ _tag: "KeyFileUnavailable", path: "/state/\u200Bengine.key", reason: "denied" }))
      ),
      "The key file /state/\\u200bengine.key cannot be used: denied"
    )
    assert.strictEqual(
      printableLine(
        sentence(fileProblem({ _tag: "KeyFileUnavailable", path: "/state/\\u200bengine.key", reason: "denied" }))
      ),
      "The key file /state/\\\\u200bengine.key cannot be used: denied"
    )
  })

  it.effect("name an address off loopback so that it shows apart from the text of its escapes, on one line", () =>
    Effect.gen(function*() {
      const character = yield* xrio(["serve", ...noBrowser, "--host", "local\u200Bhost"])
      const text = yield* xrio(["serve", ...noBrowser, "--host", "local\\u200bhost"])
      assert.strictEqual(character.code, usageError)
      assert.include(character.stderr, "--host local\\u200bhost is not")
      assert.include(text.stderr, "--host local\\\\u200bhost is not")
      const forged = yield* xrio([
        "serve",
        ...noBrowser,
        "--host",
        "0.0.0.0\nxrio: listening on http://127.0.0.1:4000/"
      ])
      assert.strictEqual(forged.stderr.trimEnd().split("\n").length, 1)
    }))
})
