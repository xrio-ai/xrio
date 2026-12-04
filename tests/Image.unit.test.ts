// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the xrio image's Dockerfile and seccomp profile hold, read from their
 * text, without Docker, so that `pnpm check` holds them in CI before a pull
 * request can merge; `infra/image/check-image.sh` checks a built image with
 * Docker.
 *
 * - The profile users run is CI's, byte for byte, the one the browser's
 *   tests pass under, and its last rule allows `clone` and `unshare`
 *   whatever their flags, the user namespaces the browser's sandbox needs.
 * - The image runs as a user named by a number other than root's, so that a
 *   runtime can tell it is not root.
 * - The image sets none of the settings that would be the same in every
 *   container started from it and that open the Engine or hold a secret: a
 *   server's key, the key turned off, the raw CDP endpoint, the proxy, the
 *   webhooks' secret, the OpenTelemetry headers.
 * - Every stage starts from an image pinned by digest, or from a stage of
 *   the file; and every step that runs apt runs in a stage of the one that
 *   sets Ubuntu's snapshot, after it does, so that a build installs the same
 *   versions whenever it runs.
 */
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

const read = (path: string) => readFileSync(`${root}${path}`, "utf8")

/** A Dockerfile's instructions, each with its continuation lines joined, comments and empty lines left out. */
const instructionsOf = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n")
    .replaceAll(/\\\n/gu, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")

/**
 * A Dockerfile's stages, in order, each with what it starts from, its name
 * if it has one, and its instructions after its FROM; and the arguments it
 * declares before its first FROM, with their defaults.
 */
const stagesOf = (text: string) => {
  const globalArguments = new Map<string, string>()
  const stages: Array<{ from: string; name: string | undefined; instructions: Array<string> }> = []
  for (const instruction of instructionsOf(text)) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/iu.exec(instruction)
    if (from !== null) {
      stages.push({ from: from[1] ?? "", name: from[2], instructions: [] })
      continue
    }
    const stage = stages.at(-1)
    if (stage !== undefined) {
      stage.instructions.push(instruction)
      continue
    }
    const argument = /^ARG\s+([A-Z_]+)=(\S+)$/u.exec(instruction)
    if (argument !== null) globalArguments.set(argument[1] ?? "", argument[2] ?? "")
  }
  return { globalArguments, stages }
}

/** What the test reads of a seccomp profile: its default action and its rules. */
const Profile = Schema.fromJsonString(
  Schema.Struct({ defaultAction: Schema.String, syscalls: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })
)

/** Whether `instruction` writes `UBUNTU_SNAPSHOT` into apt's configuration, as its first command. */
const setsSnapshot = (instruction: string) =>
  /^RUN\s+printf 'APT::Snapshot "%s";\\n' "\$\{UBUNTU_SNAPSHOT\}" > \/etc\/apt\/apt\.conf\.d\//u.test(instruction)

/** Whether `instruction` runs apt or apt-get, by name or from a bin directory. */
const runsApt = (instruction: string) => /(^|[^\w/-]|\/s?bin\/)apt(-get)?\s/u.test(instruction)

const dockerfile = read("infra/image/Dockerfile")
const { globalArguments, stages } = stagesOf(dockerfile)

describe("The image's seccomp profile", () => {
  it("is CI's, byte for byte", () => {
    assert.strictEqual(read("infra/image/seccomp.json"), read("infra/ci-runner/seccomp.json"))
  })

  it("allows clone and unshare whatever their flags, in its last rule, and refuses what no rule allows", () => {
    const profile = Schema.decodeUnknownSync(Profile)(read("infra/image/seccomp.json"))
    assert.strictEqual(profile.defaultAction, "SCMP_ACT_ERRNO")
    const last = profile.syscalls.at(-1)
    assert.deepStrictEqual(last?.["names"], ["clone", "unshare"])
    assert.strictEqual(last?.["action"], "SCMP_ACT_ALLOW")
    assert.deepStrictEqual(Object.keys(last ?? {}).toSorted(), ["action", "comment", "names"])
  })
})

describe("The image's Dockerfile", () => {
  const final = stages.at(-1)

  it("runs the image as a user named by a number other than 0", () => {
    const users = final?.instructions.filter((instruction) => /^USER\s/iu.test(instruction)) ?? []
    const user = /^USER\s+(\S+)$/iu.exec(users.at(-1) ?? "")?.[1] ?? ""
    assert.match(user, /^\d+(?::\d+)?$/u, users.join("\n"))
    assert.notStrictEqual(Number(user.split(":")[0]), 0)
  })

  it("sets no setting that opens the Engine or holds a secret", () => {
    const set = stages.flatMap((stage) => stage.instructions).filter((instruction) =>
      /^(ENV|ARG)\s/iu.test(instruction)
    )
    for (
      const name of [
        "XRIO_API_KEY",
        "XRIO_NO_AUTHENTICATION",
        "XRIO_CDP_PORT",
        "XRIO_PROXY",
        "XRIO_WEBHOOK_SECRET",
        "XRIO_OTLP_HEADERS"
      ]
    ) {
      for (const instruction of set) assert.notInclude(instruction, name)
    }
  })

  it("starts every stage from an image pinned by digest, or from one of its stages", () => {
    const names = new Set(stages.flatMap((stage) => (stage.name === undefined ? [] : [stage.name])))
    for (const stage of stages) {
      const from = stage.from.replace(/^\$\{([A-Z_]+)\}$/u, (_, name: string) => globalArguments.get(name) ?? "")
      if (names.has(from)) continue
      assert.match(from, /^[a-z0-9./:-]+@sha256:[0-9a-f]{64}$/u, stage.from)
    }
  })

  it("runs apt only in stages of the one that sets Ubuntu's snapshot, after it is set", () => {
    const base = stages.find((stage) => stage.instructions.some(setsSnapshot))
    assert.isDefined(base, "no stage sets the snapshot")
    for (const stage of stages) {
      const apt = stage.instructions.filter((instruction) => /^RUN\s/iu.test(instruction) && runsApt(instruction))
      if (apt.length === 0) continue
      if (stage === base) {
        assert.isTrue(setsSnapshot(apt[0] ?? ""), `${apt[0]} runs apt before the snapshot is set`)
        continue
      }
      assert.strictEqual(stage.from, base?.name, `a stage from ${stage.from} runs apt`)
    }
  })
})
