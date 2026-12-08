// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the xrio image's Dockerfile, seccomp profile and AppArmor profile
 * hold, read from their text, without Docker, so that `pnpm check` holds them
 * in CI before a pull request can merge; `infra/image/check-image.sh` checks
 * a built image with Docker.
 *
 * - The profile users run is CI's, byte for byte, the one the browser's
 *   tests pass under, and its last rule allows `clone` and `unshare`
 *   whatever their flags, the user namespaces the browser's sandbox needs.
 * - The AppArmor profile, for a host whose AppArmor makes Docker's own
 *   profile deny user namespaces, is Docker's own, renamed, with one rule
 *   added, `userns,`, and nothing else.
 * - The image runs as a user named by a number other than root's, so that a
 *   runtime can tell it is not root.
 * - The image sets none of the settings that would be the same in every
 *   container started from it and that open the Engine or hold a secret: a
 *   server's key, the key turned off, the raw CDP endpoint, the proxy, the
 *   webhooks' secret, the OpenTelemetry headers; not as a variable, and not
 *   as a flag in the command it runs.
 * - Every stage starts from an image pinned by digest, or from a stage of
 *   the file; and every step that runs apt runs in a stage of the one that
 *   sets Ubuntu's snapshot, after it does, so that a build installs the same
 *   versions whenever it runs.
 * - The image copies Node.js's executable with its LICENSE, into /licenses,
 *   the file of the download the executable comes from, checked against the
 *   SHA-256 the Dockerfile pins for it.
 * - The check image installs the pnpm CI's runner image does.
 *
 * Each rule is a function of a Dockerfile's text, held to the image's and to
 * copies of it broken one way each, so that a rule that reads too little
 * fails here.
 */
import { Schema } from "effect"
import { createHash } from "node:crypto"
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

/** A FROM, with an optional `--platform`, what it starts from, and an optional stage name. */
const fromPattern = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?$/iu

/**
 * A Dockerfile's stages, in order, each with what it starts from, its name
 * if it has one, and its instructions after its FROM; the arguments it
 * declares before its first FROM, with their defaults; and each FROM it
 * cannot read.
 */
const stagesOf = (text: string) => {
  const globalArguments = new Map<string, string>()
  const stages: Array<{ from: string; name: string | undefined; instructions: Array<string> }> = []
  const unread: Array<string> = []
  for (const instruction of instructionsOf(text)) {
    if (/^FROM\s/iu.test(instruction)) {
      const from = fromPattern.exec(instruction)
      if (from === null) unread.push(instruction)
      else stages.push({ from: from[1] ?? "", name: from[2], instructions: [] })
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
  return { globalArguments, stages, unread }
}

/** What the test reads of a seccomp profile: its default action and its rules. */
const Profile = Schema.fromJsonString(
  Schema.Struct({ defaultAction: Schema.String, syscalls: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })
)

/**
 * The SHA-256 of Docker's own AppArmor profile for containers as Docker
 * 29.1.3, whose seccomp profile seccomp.json is, writes it for a profile
 * named `xrio-image`: the template of `moby/profiles/apparmor` v0.1.0, which
 * moby/moby vendors at `docker-v29.1.3`, executed by Go's `text/template` as
 * that package's `InstallDefault` executes it on a host that has AppArmor's
 * `tunables/global` and `abstractions/base`, for a daemon that runs
 * unconfined. Docker 26.1.5's `profiles/apparmor/template.go` in moby/moby
 * holds the same template, compared with v0.1.0's by `diff`.
 */
const dockerAppArmorProfileSha256 = "e0abc5510a5a8e192838eb5543cde8b49f5a572df2d30ae4e56301342ed15974"

/**
 * The rule the image's AppArmor profile adds to Docker's, `userns,`, after
 * a comment of its own that says why, right after Docker's `umount,`, so
 * that it is inside the profile: AppArmor refuses the rule outside one.
 */
const addedAppArmorRule = /(?<=^ {2}umount,\n) {2}# [^\n]*\n {2}userns,\n/gmu

/**
 * Why `text` is not the image's AppArmor profile: comments alone up to its
 * first empty line, then Docker's profile as Docker writes it, with the one
 * rule `userns,` added, and nothing else.
 */
const appArmorProblems = (text: string): ReadonlyArray<string> => {
  const end = text.indexOf("\n\n")
  const header = end < 0 ? [] : text.slice(0, end).split("\n")
  const profile = end < 0 ? text : text.slice(end + 1)
  const added = [...profile.matchAll(addedAppArmorRule)].length
  const withoutAddedSha256 = createHash("sha256").update(profile.replaceAll(addedAppArmorRule, "")).digest("hex")
  return [
    // `# include`, with a space, is a comment to AppArmor's parser; `#include` is not, and fails here.
    // AppArmor 5.0.2's `apparmor_parser -p` drops the first as a comment and expands the second.
    ...(header.length > 0 && header.every((line) => /^#(?: |$)/u.test(line))
      ? []
      : ["its first lines, up to its first empty line, are not comments alone"]),
    ...(added === 1 ? [] : [`it adds the rule userns after umount ${added} times, not once`]),
    ...(withoutAddedSha256 === dockerAppArmorProfileSha256
      ? []
      : ["without the added rule, it is not Docker's profile as Docker 29.1.3 writes it for xrio-image"])
  ]
}

/** Whether `instruction` writes `UBUNTU_SNAPSHOT` into apt's configuration, as its first command. */
const setsSnapshot = (instruction: string) =>
  /^RUN\s+printf 'APT::Snapshot "%s";\\n' "\$\{UBUNTU_SNAPSHOT\}" > \/etc\/apt\/apt\.conf\.d\//u.test(instruction)

/** Whether `instruction` runs apt or apt-get, by name or from a bin directory, in a shell or in exec form. */
const runsApt = (instruction: string) => /(^|[^\w/-]|\/s?bin\/)apt(-get)?[\s"]/u.test(instruction)

/** Why the final stage's user may be root, if it may. */
const userProblems = (text: string): ReadonlyArray<string> => {
  const users = stagesOf(text).stages.at(-1)?.instructions.filter((instruction) => /^USER\s/iu.test(instruction)) ?? []
  const user = /^USER\s+(\S+)$/iu.exec(users.at(-1) ?? "")?.[1] ?? ""
  if (!/^\d+(?::\d+)?$/u.test(user)) return [`the image's user is '${user}', not a number`]
  return Number(user.split(":")[0]) === 0 ? ["the image's user is 0, root"] : []
}

/**
 * The variables that open the Engine, hold a secret, or opt in to the
 * download of Google's Widevine module as `xrio serve` starts, which a
 * container is given when it starts, by the one who starts it.
 */
const openingVariables = [
  "XRIO_API_KEY",
  "XRIO_NO_AUTHENTICATION",
  "XRIO_CDP_PORT",
  "XRIO_PROXY",
  "XRIO_WEBHOOK_SECRET",
  "XRIO_OTLP_HEADERS",
  "XRIO_WIDEVINE_DOWNLOAD"
]

/** The flags that open the Engine; its secrets have none. */
const openingFlags = ["--no-authentication", "--cdp-port"]

/** Each instruction that sets an opening variable or gives an opening flag. */
const settingProblems = (text: string): ReadonlyArray<string> =>
  // Every instruction, those before the first FROM among them, where an ARG with a default gives it to each stage that
  // names it again.
  instructionsOf(text).filter((instruction) =>
    (/^(ENV|ARG)\s/iu.test(instruction) && openingVariables.some((name) => instruction.includes(name)))
    || (/^(CMD|ENTRYPOINT|RUN)\s/iu.test(instruction) && openingFlags.some((flag) => instruction.includes(flag)))
  )

/** Each FROM that is not of a stage of the file nor pinned by digest, or that cannot be read. */
const pinProblems = (text: string): ReadonlyArray<string> => {
  const { globalArguments, stages, unread } = stagesOf(text)
  const names = new Set(stages.flatMap((stage) => (stage.name === undefined ? [] : [stage.name])))
  return [
    ...unread,
    ...stages.flatMap((stage) => {
      const from = stage.from.replace(/^\$\{([A-Z_]+)\}$/u, (_, name: string) => globalArguments.get(name) ?? "")
      return names.has(from) || /^[a-z0-9./:-]+@sha256:[0-9a-f]{64}$/u.test(from) ? [] : [stage.from]
    })
  ]
}

/** Each step that runs apt outside the stages of the one that sets the snapshot, or before it is set. */
const aptProblems = (text: string): ReadonlyArray<string> => {
  const { stages } = stagesOf(text)
  const base = stages.find((stage) => stage.instructions.some(setsSnapshot))
  if (base === undefined) return ["no stage sets the snapshot"]
  return stages.flatMap((stage) => {
    const set = stage === base ? stage.instructions.findIndex(setsSnapshot) : -1
    return stage.instructions.filter((instruction, index) =>
      /^RUN\s/iu.test(instruction) && runsApt(instruction)
      && (stage === base ? index < set : stage.from !== base.name)
    )
  })
}

/** The step of the node stage that checks Node.js's LICENSE against its pin. */
const nodeLicenseCheck = `echo "\${NODE_LICENSE_SHA256}  /opt/node/LICENSE" | sha256sum -c -`

/**
 * Why the image may not hold Node.js's LICENSE as the file of the download
 * its executable comes from: the final stage copies the executable alone
 * from the node stage, so it must copy that stage's LICENSE into /licenses
 * too; and the node stage must pin the LICENSE's SHA-256 and check it in
 * the step that unpacks the download, after it does.
 */
const nodeLicenseProblems = (text: string): ReadonlyArray<string> => {
  const { stages } = stagesOf(text)
  const final = stages.at(-1)?.instructions ?? []
  const node = stages.find((stage) => stage.name === "node")?.instructions ?? []
  const unpacking = node.find((instruction) => instruction.includes("tar -xzf /tmp/node.tar.gz -C /opt/node ")) ?? ""
  const unpack = unpacking.indexOf("tar -xzf /tmp/node.tar.gz")
  return [
    ...(final.includes("COPY --from=node /opt/node/bin/node /usr/local/bin/node")
        && !final.includes("COPY --from=node /opt/node/LICENSE /licenses/node/LICENSE")
      ? ["the image copies Node.js's executable without its LICENSE"]
      : []),
    ...(node.some((instruction) => /^ARG NODE_LICENSE_SHA256=[0-9a-f]{64}$/u.test(instruction))
      ? []
      : ["the node stage pins no NODE_LICENSE_SHA256"]),
    ...(unpack >= 0 && unpacking.indexOf(nodeLicenseCheck) > unpack
      ? []
      : ["the node stage does not check Node.js's LICENSE after it unpacks the download"])
  ]
}

const dockerfile = read("infra/image/Dockerfile")

/** The image's Dockerfile with `instruction` added after its last line that `after` matches. */
const withAfter = (after: RegExp, instruction: string) => {
  const lines = dockerfile.split("\n")
  const at = lines.findLastIndex((line) => after.test(line))
  assert.isAtLeast(at, 0, String(after))
  return [...lines.slice(0, at + 1), instruction, ...lines.slice(at + 1)].join("\n")
}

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

describe("The image's AppArmor profile", () => {
  const profile = read("infra/image/xrio-image.apparmor")

  it("is Docker's own, renamed xrio-image, with the one rule userns added and nothing else", () => {
    assert.deepStrictEqual(appArmorProblems(profile), [])
  })

  it("refuses a copy with another rule, without userns, with userns outside the profile, or with a rule before its first empty line", () => {
    const rule = "  userns,\n"
    const [added] = profile.match(addedAppArmorRule) ?? []
    assert.isDefined(added)
    assert.isNotEmpty(appArmorProblems(`${profile.replace(added, "")}${added}`), "userns after the profile's end")
    assert.isNotEmpty(appArmorProblems(profile.replace(rule, `${rule}  ptrace,\n`)), "another rule")
    assert.isNotEmpty(appArmorProblems(profile.replace(rule, `${rule}${rule}`)), "userns twice")
    assert.isNotEmpty(appArmorProblems(profile.replace(addedAppArmorRule, "")), "no userns")
    assert.isNotEmpty(appArmorProblems(profile.replace(rule, "  userns create,\n")), "another form of the rule")
    assert.isNotEmpty(appArmorProblems(profile.replace(/peer=xrio-image,\n\}/u, "peer=docker-default,\n}")), "a peer")
    assert.isNotEmpty(appArmorProblems(`capability sys_admin,\n${profile}`), "a rule in the header")
    assert.isNotEmpty(appArmorProblems(`#include <abstractions/nameservice>\n${profile}`), "an include in the header")
  })
})

describe("The image's Dockerfile", () => {
  it("runs the image as a user named by a number other than 0", () => {
    assert.deepStrictEqual(userProblems(dockerfile), [])
    assert.isNotEmpty(userProblems(dockerfile.replace(/^USER 10001:10001$/mu, "USER xrio")))
    assert.isNotEmpty(userProblems(dockerfile.replace(/^USER 10001:10001$/mu, "USER 0:0")))
    assert.isNotEmpty(userProblems(withAfter(/^CMD /u, "USER root")))
  })

  it("sets no setting that opens the Engine, holds a secret or opts in to Widevine's download, as a variable or a flag", () => {
    assert.deepStrictEqual(settingProblems(dockerfile), [])
    for (const name of openingVariables) {
      // After EXPOSE, a line of its own, so that each copy is a whole Dockerfile broken one way.
      assert.isNotEmpty(settingProblems(withAfter(/^EXPOSE /u, `ENV ${name}=x`)), name)
      assert.isNotEmpty(settingProblems(withAfter(/^EXPOSE /u, `ARG ${name}=x`)), name)
      assert.isNotEmpty(settingProblems(`ARG ${name}=x\n${dockerfile}`), name)
    }
    for (const flag of openingFlags) {
      assert.isNotEmpty(settingProblems(dockerfile.replace(/^CMD \["serve"\]$/mu, `CMD ["serve", "${flag}"]`)), flag)
    }
  })

  it("starts every stage from an image pinned by digest, or from one of its stages", () => {
    assert.deepStrictEqual(pinProblems(dockerfile), [])
    assert.isNotEmpty(pinProblems(withAfter(/^CMD /u, "FROM ubuntu:24.04")))
    assert.isNotEmpty(pinProblems(withAfter(/^CMD /u, "FROM --platform=linux/amd64 ubuntu:24.04 AS other")))
    assert.deepStrictEqual(
      pinProblems(withAfter(/^CMD /u, "FROM --platform=linux/amd64 base AS other")),
      [],
      "a stage of the file, with a platform"
    )
  })

  it("runs apt only in stages of the one that sets Ubuntu's snapshot, after it is set", () => {
    assert.deepStrictEqual(aptProblems(dockerfile), [])
    const beforeSnapshot = (step: string) => withAfter(/^ARG UBUNTU_SNAPSHOT=/u, step)
    assert.isNotEmpty(aptProblems(beforeSnapshot("RUN apt-get update")))
    assert.isNotEmpty(aptProblems(beforeSnapshot(`RUN ["apt-get", "update"]`)))
    assert.isNotEmpty(aptProblems(beforeSnapshot("RUN /usr/bin/apt update")))
    const fromUbuntu = `FROM ${/^ARG BASE=(\S+)$/mu.exec(dockerfile)?.[1]} AS other\nRUN apt-get update`
    assert.isNotEmpty(aptProblems(withAfter(/^CMD /u, fromUbuntu)))
  })

  it("copies Node.js's LICENSE into /licenses with its executable, from the download it checks against its pin", () => {
    assert.deepStrictEqual(nodeLicenseProblems(dockerfile), [])
    const copy = /^COPY --from=node \/opt\/node\/LICENSE \/licenses\/node\/LICENSE$/mu
    assert.isNotEmpty(nodeLicenseProblems(dockerfile.replace(copy, "")))
    assert.isNotEmpty(
      nodeLicenseProblems(dockerfile.replace(copy, "COPY --from=node /opt/node/LICENSE /opt/node/LICENSE"))
    )
    assert.isNotEmpty(
      nodeLicenseProblems(dockerfile.replace(/^ARG NODE_LICENSE_SHA256=\S+$/mu, "ARG NODE_LICENSE_SHA256"))
    )
    assert.isNotEmpty(nodeLicenseProblems(dockerfile.replace(`  ${nodeLicenseCheck}; \\\n`, "")))
    const checkedFirst = dockerfile
      .replace(`  ${nodeLicenseCheck}; \\\n`, "")
      .replace("  mkdir /opt/node; \\\n", `  mkdir /opt/node; \\\n  ${nodeLicenseCheck}; \\\n`)
    assert.notStrictEqual(checkedFirst, dockerfile)
    assert.isNotEmpty(nodeLicenseProblems(checkedFirst))
  })
})

/** The pnpm version the Dockerfile at `path` names in its PNPM_VERSION. */
const pnpmVersionOf = (path: string) => /^ARG PNPM_VERSION=(\S+)$/mu.exec(read(path))?.[1]

describe("The check image", () => {
  it("installs the pnpm of CI's runner image", () => {
    assert.isDefined(pnpmVersionOf("infra/image/check/Dockerfile"))
    assert.strictEqual(pnpmVersionOf("infra/image/check/Dockerfile"), pnpmVersionOf("infra/ci-runner/Dockerfile"))
  })
})
