// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/build.sh`'s steps, none of them with Docker. `context`, in a
 * Git repository made here: it writes the image's build context from the
 * commit given alone, the package, the Dockerfile and start.sh all from that
 * commit whatever the checkout's HEAD, changed files, untracked or ignored
 * files hold, with the commit and each input's SHA-256 as the Dockerfile's
 * arguments and the location database unpacked from its gzip download; it
 * refuses a commit the checkout does not hold, a folder that is not the top
 * of a Git checkout, a browser archive, a database download or a release list
 * that is not a file, an option other than --release-list, an input whose
 * copy has another SHA-256, a download that is not gzip, a sum not of 64
 * lowercase hexadecimal digits, a commit not given by its full name, a
 * folder that exists, and a package that holds the Widevine download; it removes its export, and the context it did not
 * finish, when it fails or a signal ends it, and leaves the folder another
 * run made first. `image` refuses a context whose
 * build arguments it cannot read, or the options --quiet and --iidfile,
 * before it runs Docker, and, against a stand-in for Docker's legacy builder,
 * removes the steps its build made that the image is not built on and the
 * image the tag named before, never a step with a tag, one whose tags read
 * right before its removal name one, or another image's parent. `save`,
 * against stand-ins for Docker and check-image.sh, saves an image only once
 * the check passed it, and leaves no folder when a signal ends it. Each
 * refuses to start, before it asks Docker anything, while another run holds
 * the lock they share.
 */
import { it as effectIt } from "@effect/vitest"
import { Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { afterEach, assert, beforeEach, describe, it } from "vitest"

const script = fileURLToPath(new URL("../infra/image/build.sh", import.meta.url))

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex")

/**
 * Runs build.sh with `args`, under a umask that takes every permission from
 * others and writing from the group, as a careful user's may: its exit
 * status and what it wrote on standard error.
 */
const build = (...args: ReadonlyArray<string>) => {
  const ran = spawnSync("bash", ["-c", "umask 027 && exec bash \"$0\" \"$@\"", script, ...args], { encoding: "utf8" })
  return { status: ran.status, stderr: ran.stderr }
}

// Git without the machine's or the user's settings, so that no excludes file
// or other setting of theirs changes what a repository made here holds.
const gitEnvironment = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
/** Runs git in `repository`, as a user of its own, and returns what it printed. */
const gitIn = (repository: string, ...args: ReadonlyArray<string>) => {
  const ran = spawnSync(
    "git",
    [
      "-C",
      repository,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args
    ],
    { encoding: "utf8", env: gitEnvironment }
  )
  assert.strictEqual(ran.status, 0, ran.stderr)
  return ran.stdout.trim()
}
// Resolved before `PATH` changes, so that no stand-in is ever taken for them.
const realBash = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim()
const realMkdir = spawnSync("bash", ["-c", "command -v mkdir"], { encoding: "utf8" }).stdout.trim()
// macOS has no flock. There, a stand-in that takes no lock lets image and save
// reach Docker's stand-in, and the cases of the lock itself run only where
// flock is.
const hasFlock = spawnSync("bash", ["-c", "command -v flock"], { encoding: "utf8" }).status === 0
const standInFlock = "#!/bin/sh\nexit 0\n"

/** Waits, 50 ms at a time and 10 s at most, until `done` holds. */
const waitFor = async (done: () => boolean, what: string, tries = 200): Promise<void> => {
  if (done()) return
  assert.isAbove(tries, 0, what)
  await new Promise((resolve) => setTimeout(resolve, 50))
  return waitFor(done, what, tries - 1)
}

/**
 * Runs bash with `args` as the leader of a process group of its own, waits
 * until the file `waiting` exists, which a stand-in writes once it waits, and
 * ends the group with SIGTERM, as an interrupt from a terminal reaches every
 * process of its group: the status the run ended with.
 */
const endedBySignal = async (
  args: ReadonlyArray<string>,
  options: { cwd?: string; env: NodeJS.ProcessEnv },
  waiting: string
) => {
  const ran = spawn(realBash, args, { ...options, detached: true, stdio: "ignore" })
  const ended = new Promise<number | null>((resolve) => ran.on("close", (code) => resolve(code)))
  await waitFor(() => existsSync(waiting), "the stand-in did not start waiting")
  // A group of the test's own child alone: never 0, which would be the test's own group.
  assert.isAbove(ran.pid ?? 0, 0)
  process.kill(-(ran.pid ?? 0), "SIGTERM")
  return ended
}

describe("build.sh image", () => {
  let folder = ""
  const commit = "0123456789abcdef0123456789abcdef01234567"

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-build-"))
    writeFileSync(join(folder, "Dockerfile"), "FROM scratch\n")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it("refuses invalid build arguments before it runs Docker", () => {
    const lines = [
      "XRIO_PACKAGE_SHA256=not-a-sum",
      "--network=host",
      `lower_case=${sha256("x")}`,
      // A commit's 40 digits pass for XRIO_REVISION alone.
      `XRIO_PACKAGE_SHA256=${commit}`,
      "XRIO_REVISION=HEAD",
      "XRIO_VERSION=main"
    ]
    for (const line of lines) {
      writeFileSync(join(folder, "build-args"), `${line}\n`)
      const { status, stderr } = build("image", folder, "xrio:test")
      assert.strictEqual(status, 1, line)
      assert.include(
        stderr,
        "holds a line other than a SHA-256, XRIO_REVISION=<commit> or XRIO_VERSION=<version>",
        line
      )
    }
  })
})

/** An image's full ID in the cases below: its short ID, as the legacy builder's log gives it, then zeros. */
const full = (short: string) => `sha256:${short}${"0".repeat(52)}`
/** The `docker image rm` calls among `calls`, each as the ID it named. */
const removals = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter((call) => call[1] === "image" && call[2] === "rm").map((call) => call[4])

/** An image of the stand-in's Docker after the build: its short ID, its parent's and its number of tags. */
interface Image {
  readonly id: string
  readonly parent?: string
  readonly tags?: number
}

/**
 * The world a case builds in: Docker's images after the build, those it held
 * before it, the build's log, the ID it gives and the image the tag named
 * before, if any. Each image's history is read from its parents, as on the
 * build server, where `docker history --quiet --no-trunc` lists the same IDs
 * as the parents down to the first image built elsewhere, then `<missing>`.
 */
interface World {
  readonly images: ReadonlyArray<Image>
  readonly before: ReadonlyArray<string>
  readonly log: string
  readonly built: string
  readonly displaced?: string
  readonly refused?: ReadonlyArray<string>
  /** Images `docker images` lists after the build but Docker no longer has when they are read, as another run removed them. */
  readonly gone?: ReadonlyArray<string>
  /** Images another build tags after the reading of every image, before their removal. */
  readonly late?: ReadonlyArray<string>
}

// Every step of the stand-in, one word per line, so that a case asserts each call's exact words.
const standInDocker = (end: string) =>
  [
    "#!/usr/bin/env bash",
    `printf '%s\\n' docker "$@" '${end}' >> "$LOG"`,
    "if [[ $* == 'images --all --quiet --no-trunc' ]]; then",
    "  if [[ -e $STATE/built ]]; then cut -d '|' -f 1 \"$STATE/after\"; cat \"$STATE/gone\"; else cat \"$STATE/before\"; fi; exit 0",
    "fi",
    "if [[ $1 == build ]]; then",
    "  [[ $2 == --iidfile ]] || { echo 'stand-in docker: no --iidfile' >&2; exit 2; }",
    "  : > \"$STATE/built\"; cat \"$STATE/build.log\"",
    "  if [[ -n ${BUILD_WAITS:-} ]]; then : > \"$BUILD_WAITS\"; for _ in {1..200}; do [[ -e $BUILD_GOES ]] && break; sleep 0.05; done; fi",
    "  [[ ${BUILD_STATUS:-0} == 0 ]] || exit 1",
    "  cp \"$STATE/id\" \"$3\"; exit 0",
    "fi",
    "if [[ $1 == image && $2 == inspect && $3 == --format && $4 == '{{.Id}}' ]]; then",
    "  if [[ $5 == xrio:test && -s $STATE/displaced ]]; then cat \"$STATE/displaced\"; exit 0; fi",
    "  if [[ $5 =~ ^[0-9a-f]{12}$ ]]; then printf 'sha256:%s%052d\\n' \"$5\" 0; exit 0; fi",
    "  echo \"Error: No such image: $5\" >&2; exit 1",
    "fi",
    "if [[ $1 == image && $2 == inspect && $3 == --format && $4 == '{{.Id}}|{{index . \"Parent\"}}|{{len .RepoTags}}' ]]; then",
    "  shift 4; status=0",
    "  for each in \"$@\"; do grep -- \"^$each|\" \"$STATE/after\" || status=1; done",
    "  exit \"$status\"",
    "fi",
    "if [[ $1 == image && $2 == inspect && $3 == --format && $4 == '{{len .RepoTags}}' ]]; then",
    "  if grep -qxF -- \"$5\" \"$STATE/late\"; then echo 1; exit 0; fi",
    "  grep -- \"^$5|\" \"$STATE/after\" | cut -d '|' -f 3 | grep . || exit 1; exit 0",
    "fi",
    "if [[ $1 == history && $2 == --quiet && $3 == --no-trunc ]]; then",
    "  cat \"$STATE/history/${4#sha256:}\" 2> /dev/null || { echo \"Error: No such image: $4\" >&2; exit 1; }; exit 0",
    "fi",
    "if [[ $1 == image && $2 == rm && $3 == --no-prune ]]; then",
    "  echo \"stand-in docker: removing $4\" >&2",
    "  ! grep -qxF -- \"$4\" \"$STATE/refused\" || { echo \"Error: conflict: unable to delete $4\" >&2; exit 1; }",
    "  echo \"Deleted: $4\"; exit 0",
    "fi",
    "echo \"stand-in docker: a call it does not know: $*\" >&2; exit 2",
    ""
  ].join("\n")

/** A step of the legacy builder's log: a `Step` line, the step's own lines, and its ID. */
const stepLines = (n: number, id: string, cached: boolean) => [
  `Step ${n}/99 : RUN true`,
  ...(cached ? [" ---> Using cache"] : [` ---> Running in ${"9".repeat(12)}`]),
  ` ---> ${id}`,
  ...(cached ? [] : [`Removing intermediate container ${"9".repeat(12)}`])
]

describe("build.sh image, the steps it leaves", () => {
  let folder = ""
  const pathOf = (...names: ReadonlyArray<string>) => join(folder, ...names)
  const end = "--end of call--"

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-steps-"))
    mkdirSync(pathOf("context"))
    mkdirSync(pathOf("bin"))
    writeFileSync(pathOf("context", "Dockerfile"), "FROM scratch\n")
    writeFileSync(pathOf("context", "build-args"), `XRIO_PACKAGE_SHA256=${sha256("x")}\n`)
    writeFileSync(pathOf("bin", "docker"), standInDocker(end), { mode: 0o755 })
    if (!hasFlock) writeFileSync(pathOf("bin", "flock"), standInFlock, { mode: 0o755 })
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  /**
   * Writes `world` for the stand-in: image's arguments with `options`, its
   * environment, with the case's folder as TMPDIR, so that its lock is the
   * case's own, and a reader of each Docker call's words.
   */
  const prepare = (world: World, options: ReadonlyArray<string> = [], env: Record<string, string> = {}) => {
    const state = pathOf(`state-${Math.random().toString(16).slice(2)}`)
    mkdirSync(join(state, "history"), { recursive: true })
    const parentOf = new Map(world.images.map((each) => [each.id, each.parent]))
    const historyOf = (id: string): Array<string> => {
      const parent = parentOf.get(id)
      return [full(id), ...(parent === undefined ? ["<missing>"] : historyOf(parent))]
    }
    for (const each of world.images) {
      writeFileSync(join(state, "history", full(each.id).slice(7)), `${historyOf(each.id).join("\n")}\n`)
    }
    writeFileSync(
      join(state, "after"),
      world.images.map((each) =>
        `${full(each.id)}|${each.parent === undefined ? "<no value>" : full(each.parent)}|${each.tags ?? 0}\n`
      ).join("")
    )
    writeFileSync(join(state, "before"), world.before.map((id) => `${full(id)}\n`).join(""))
    writeFileSync(join(state, "build.log"), world.log)
    writeFileSync(join(state, "id"), full(world.built))
    writeFileSync(join(state, "displaced"), world.displaced === undefined ? "" : `${full(world.displaced)}\n`)
    writeFileSync(join(state, "refused"), (world.refused ?? []).map((id) => `${full(id)}\n`).join(""))
    writeFileSync(join(state, "gone"), (world.gone ?? []).map((id) => `${full(id)}\n`).join(""))
    writeFileSync(join(state, "late"), (world.late ?? []).map((id) => `${full(id)}\n`).join(""))
    const log = join(state, "log")
    const calls = () => {
      const logged = existsSync(log) ? readFileSync(log, "utf8") : ""
      return logged.split(`${end}\n`).filter((call) => call !== "").map((call) => call.trimEnd().split("\n"))
    }
    return {
      args: [script, "image", pathOf("context"), "xrio:test", ...options],
      env: {
        ...process.env,
        ...env,
        LOG: log,
        STATE: state,
        TMPDIR: folder,
        PATH: `${pathOf("bin")}:${process.env.PATH ?? ""}`
      },
      calls
    }
  }
  /** Runs image in `world` with `options`: its status, output, and each Docker call's words. */
  const image = (
    world: World,
    options: ReadonlyArray<string> = [],
    env: Record<string, string> = {},
    timeout?: number
  ) => {
    const { args, calls, env: environment } = prepare(world, options, env)
    const ran = spawnSync(realBash, args, {
      encoding: "utf8",
      env: environment,
      ...(timeout === undefined ? {} : { timeout })
    })
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr, calls: calls() }
  }

  // A build of four stages: base, on the base image a; node, whose one step
  // c comes from the cache; browser, whose two steps d and e the build makes;
  // and the final stage, f, built on base's step b.
  const a = "a".repeat(12)
  const b = "b".repeat(12)
  const c = "c".repeat(12)
  const d = "d".repeat(12)
  const e = "e".repeat(12)
  const f = "f".repeat(12)
  const fourStages: World = {
    images: [
      { id: a, tags: 1 },
      { id: b, parent: a },
      { id: c, parent: b },
      { id: d, parent: b },
      { id: e, parent: d },
      { id: f, parent: b, tags: 1 }
    ],
    before: [a, c],
    log: [
      "Step 1/99 : FROM ubuntu AS base",
      ` ---> ${a}`,
      ...stepLines(2, b, false),
      "Step 3/99 : FROM base AS node",
      ` ---> ${b}`,
      ...stepLines(4, c, true),
      "Step 5/99 : FROM base AS browser",
      ` ---> ${b}`,
      ...stepLines(6, d, false),
      ...stepLines(7, e, false),
      "Step 8/99 : FROM base",
      ` ---> ${b}`,
      ...stepLines(9, f, false),
      `Successfully built ${f}`,
      "Successfully tagged xrio:test",
      ""
    ].join("\n"),
    built: f
  }

  it("removes, children first, the steps this build made that the image is not built on, says each, and prints the image's ID alone", () => {
    const { calls, status, stderr, stdout } = image(fourStages)
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(stdout, `${full(f)}\n`)
    assert.deepStrictEqual(removals(calls), [full(e), full(d)])
    assert.include(stderr, `build.sh: removed ${full(e)}, a step of this build that xrio:test is not built on`)
    assert.include(stderr, `build.sh: removed ${full(d)}, a step of this build that xrio:test is not built on`)
  })

  it("says each removal's command, with the image's full ID, before it runs it", () => {
    const { stderr } = image(fourStages)
    for (const step of [e, d]) {
      const said = `build.sh: docker image rm --no-prune ${
        full(step)
      }, a step of this build that xrio:test is not built on`
      // The stand-in says this as soon as Docker is asked to remove the step.
      const started = `stand-in docker: removing ${full(step)}`
      assert.include(stderr, said)
      assert.include(stderr, started)
      assert.isBelow(stderr.indexOf(said), stderr.indexOf(started))
    }
  })

  it.runIf(hasFlock)(
    "refuses a second run while the first holds the lock, before the second asks Docker anything, and the first removes its own steps all the same",
    async () => {
      const waiting = pathOf("waiting")
      const goes = pathOf("goes")
      const first = prepare(fourStages, [], { BUILD_WAITS: waiting, BUILD_GOES: goes })
      const running = spawn(realBash, first.args, { env: first.env, stdio: ["ignore", "pipe", "pipe"] })
      let stdout = ""
      let stderr = ""
      running.stdout.on("data", (chunk) => (stdout += String(chunk)))
      running.stderr.on("data", (chunk) => (stderr += String(chunk)))
      const ended = new Promise<number | null>((resolve) => running.on("close", (code) => resolve(code)))
      let status: number | null = null
      try {
        await waitFor(() => existsSync(waiting), "the first run's build did not start")
        // Bounded, so that a lock that waited instead of refusing fails the case rather than hanging it.
        const second = image(fourStages, [], {}, 20_000)
        assert.strictEqual(second.status, 1)
        assert.include(
          second.stderr,
          `build.sh: another run of build.sh image or save holds ${
            pathOf("xrio-image-build.lock")
          }, so this one did not start`
        )
        assert.deepStrictEqual(second.calls, [])
      } finally {
        // The first run goes on, and ends before the case's folder is removed; its stand-in waits 10 s at most.
        writeFileSync(goes, "")
        status = await ended
      }
      assert.strictEqual(status, 0, stderr)
      assert.strictEqual(stdout, `${full(f)}\n`)
      assert.deepStrictEqual(removals(first.calls()), [full(e), full(d)])
      // Once the first has ended, the lock is free again.
      assert.strictEqual(image(fourStages).status, 0)
    }
  )

  it("leaves a step another build tagged after every image was read", () => {
    const { calls, status, stderr } = image({ ...fourStages, late: [e] })
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [])
  })

  it("reads each image alone when one went between the listing and the reading, and goes on", () => {
    const { calls, status, stderr, stdout } = image({ ...fourStages, gone: ["4".repeat(12)] })
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(stdout, `${full(f)}\n`)
    assert.deepStrictEqual(removals(calls), [full(e), full(d)])
  })

  it("reads the tag and lists Docker's images before it builds, and takes the image's ID from the build itself", () => {
    const { calls } = image(fourStages)
    assert.deepStrictEqual(calls.slice(0, 3).map((call) => call.slice(1, 3)), [
      ["image", "inspect"],
      ["images", "--all"],
      ["build", "--iidfile"]
    ])
    assert.notInclude(calls.slice(3).map((call) => call.at(-1)), "xrio:test")
  })

  it("leaves a step taken from the cache, even one Docker did not hold before the build, as another build's", () => {
    const { calls, status, stderr } = image({ ...fourStages, before: [a] })
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [full(e), full(d)])
  })

  it("leaves a step another image is built on, and every step below it", () => {
    const { calls, status, stderr } = image({
      ...fourStages,
      images: [...fourStages.images, { id: "7".repeat(12), parent: e }]
    })
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [])
  })

  it("leaves a step with a tag, and every step below it", () => {
    const images = fourStages.images.map((each) => each.id === e ? { ...each, tags: 1 } : each)
    const { calls, status, stderr } = image({ ...fourStages, images })
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [])
  })

  it("removes the image the tag named before, and its steps down to one the new image is built on", () => {
    const x = "8".repeat(12)
    const y = "6".repeat(12)
    const world: World = {
      ...fourStages,
      images: [...fourStages.images, { id: y, parent: b }, { id: x, parent: y }],
      before: [...fourStages.before, b, y, x],
      displaced: x
    }
    const { calls, status, stderr } = image(world)
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [full(e), full(d), full(x), full(y)])
    assert.include(stderr, `build.sh: removed ${full(x)}, the image xrio:test named before this build, or a step of it`)
  })

  it("removes the image the tag named before when it has no parent, as one loaded from an archive", () => {
    const x = "8".repeat(12)
    const world: World = {
      ...fourStages,
      images: [...fourStages.images, { id: x }],
      before: [...fourStages.before, x],
      displaced: x
    }
    const { calls, status, stderr } = image(world)
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [full(e), full(d), full(x)])
  })

  it("leaves out the image the tag named before when Docker no longer has its history, and still succeeds", () => {
    const { calls, status, stderr, stdout } = image({ ...fourStages, displaced: "8".repeat(12) })
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(stdout, `${full(f)}\n`)
    assert.deepStrictEqual(removals(calls), [full(e), full(d)])
  })

  it("leaves the image the tag named before when it has another tag", () => {
    const x = "8".repeat(12)
    const y = "6".repeat(12)
    const world: World = {
      ...fourStages,
      images: [...fourStages.images, { id: y, parent: b }, { id: x, parent: y, tags: 1 }],
      before: [...fourStages.before, b, y, x],
      displaced: x
    }
    const { calls } = image(world)
    assert.deepStrictEqual(removals(calls), [full(e), full(d)])
  })

  it("says a removal Docker refuses, leaves the steps below it, and still succeeds", () => {
    const { calls, status, stderr, stdout } = image({ ...fourStages, refused: [e] })
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(stdout, `${full(f)}\n`)
    assert.include(
      stderr,
      `build.sh: Docker did not remove ${full(e)}, a step of this build that xrio:test is not built on`
    )
    assert.deepStrictEqual(removals(calls), [full(e)])
  })

  it("removes nothing, and gives Docker's output, when the build fails", () => {
    const { calls, status, stderr, stdout } = image(fourStages, [], { BUILD_STATUS: "1" })
    assert.strictEqual(status, 1)
    assert.strictEqual(stdout, "")
    assert.include(stderr, "Step 9/99 : RUN true")
    assert.include(stderr, "build.sh: docker build did not build")
    assert.deepStrictEqual(removals(calls), [])
  })

  it("removes nothing when the log names no step, as BuildKit's does", () => {
    const { calls, status, stderr } = image({
      ...fourStages,
      log: "#1 [internal] load build definition from Dockerfile\n#9 DONE 0.1s\n"
    })
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(removals(calls), [])
  })

  it("refuses --quiet and --iidfile among Docker's options, before it runs Docker, since it reads both itself", () => {
    for (const option of ["--quiet", "-q", "-q=true", "--quiet=true", "--iidfile=/tmp/id", "--iidfile"]) {
      const { calls, status, stderr } = image(fourStages, [option])
      assert.strictEqual(status, 1, option)
      assert.include(stderr, `${option} is build.sh's own`, option)
      assert.deepStrictEqual(calls, [], option)
    }
  })

  effectIt.prop(
    "removes, from the stage's last step down, each step the build made, and stops at the first it took from the cache or Docker held",
    [Schema.Array(Schema.Struct({ cached: Schema.Boolean, held: Schema.Boolean }))],
    ([steps]) => {
      const ids = steps.map((_, i) => `5${i.toString(16).padStart(11, "0")}`)
      const images: Array<Image> = [
        { id: a, tags: 1 },
        ...ids.map((id, i) => ({ id, parent: ids[i - 1] ?? a })),
        { id: f, parent: a, tags: 1 }
      ]
      const log = [
        "Step 1/99 : FROM ubuntu AS stage",
        ` ---> ${a}`,
        ...steps.flatMap((step, i) => stepLines(i + 2, ids[i] ?? "", step.cached)),
        "Step 98/99 : FROM ubuntu",
        ` ---> ${a}`,
        ...stepLines(99, f, false),
        ""
      ].join("\n")
      const before = [a, ...ids.filter((_, i) => steps[i]?.held === true)]
      const expected: Array<string> = []
      for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i]
        if (step === undefined || step.cached || step.held) break
        expected.push(full(ids[i] ?? ""))
      }
      const { calls, status, stderr } = image({ images, before, log, built: f })
      assert.strictEqual(status, 0, stderr)
      assert.deepStrictEqual(removals(calls), expected)
    },
    { timeout: 120_000, arbitrary: { runs: 25 } }
  )
})

/**
 * `context`, run from a copy of build.sh in a Git repository made here, with
 * a stand-in for the commit's `infra/packages/pack.sh`, committed there, that
 * packs a listing of each file of the package's folder and its text, as
 * `package/files.txt` in a gzip tar archive, which build.sh unpacks to check
 * it holds nothing of the Widevine download, with the commit's own check, and a
 * stand-in for `pnpm` first on `PATH` that logs where it ran and what it was
 * asked, and a stand-in for `mkdir`, which, for the folder a case names,
 * either waits once it made it, until a signal ends it, or finds it made
 * first, as by another run. So each case reads which files the package, the
 * Dockerfile and start.sh came from, and what is left after a failure or a
 * signal.
 */
describe("build.sh context", () => {
  const inputs = { archive: "the browser's archive", database: "the database" }
  // The database's download, the gzip file a release list names, as its bytes.
  const download = gzipSync(inputs.database)
  const downloadSum = createHash("sha256").update(download).digest("hex")
  let folder = ""
  let first = ""
  const pathOf = (...names: ReadonlyArray<string>) => join(folder, ...names)
  const inTree = (...names: ReadonlyArray<string>) => pathOf("tree", ...names)

  /** Writes each file, by its path in the tree, with its text. */
  const writeTree = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(inTree(path)), { recursive: true })
      writeFileSync(inTree(path), text)
    }
  }
  /** Writes and commits each file, and returns the commit's full name. */
  const commitTree = (files: Record<string, string>, ...init: ReadonlyArray<string>) => {
    if (init.length > 0) gitIn(inTree(), "init", "--quiet", ...init)
    writeTree(files)
    gitIn(inTree(), "add", "--all")
    gitIn(inTree(), "commit", "--quiet", "--message", "a commit")
    return gitIn(inTree(), "rev-parse", "HEAD")
  }
  const commitFiles = {
    "infra/image/build.sh": readFileSync(script, "utf8"),
    "infra/image/Dockerfile": "the commit's Dockerfile\n",
    "infra/image/start.sh": "the commit's entry point\n",
    "infra/packages/pack.sh": [
      "pack_package() {",
      "  printf '%s\\n' \"$@\" > \"$LOGS/pack\"",
      "  [ -z \"${PACK_FAILS:-}\" ] || return 1",
      "  mkdir -p \"$2/staged/package\" || return 1",
      "  (cd \"$1\" && find . -type f | LC_ALL=C sort | while IFS= read -r f; do printf '%s: %s\\n' \"$f\" \"$(cat \"$f\")\"; done) > \"$2/staged/package/files.txt\"",
      "  tar -czf \"$2/xrio.tgz\" -C \"$2/staged\" package || return 1",
      "  echo \"$2/xrio.tgz\"",
      "}",
      ""
    ].join("\n"),
    "infra/packages/widevine-marks.sh": readFileSync(
      fileURLToPath(new URL("../infra/packages/widevine-marks.sh", import.meta.url)),
      "utf8"
    ),
    "apps/xrio/package.json": "{\"version\":\"0.1.0\"}",
    "apps/xrio/persona.json": "the commit's Persona",
    ".gitignore": "dist/\n"
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-context-"))
    mkdirSync(pathOf("tree"))
    mkdirSync(pathOf("bin"))
    mkdirSync(pathOf("logs"))
    writeFileSync(
      pathOf("bin", "pnpm"),
      "#!/bin/sh\nprintf '%s %s\\n' \"$PWD\" \"$*\" >> \"$LOGS/pnpm\"\nif [ -n \"${PNPM_WAITS:-}\" ]; then : > \"$LOGS/waiting\"; sleep 30; fi\n",
      { mode: 0o755 }
    )
    writeFileSync(
      pathOf("bin", "mkdir"),
      [
        "#!/bin/sh",
        "for last; do :; done",
        // Another run's mkdir of the same path, between build.sh's check and its own.
        `if [ "$last" = "\${MKDIR_RACED:-}" ]; then "${realMkdir}" "$@"; fi`,
        `"${realMkdir}" "$@" || exit`,
        `if [ "$last" = "\${MKDIR_WAITS:-}" ]; then : > "$LOGS/waiting"; sleep 30; fi`,
        ""
      ].join("\n"),
      { mode: 0o755 }
    )
    writeFileSync(pathOf("browser.tar.xz"), inputs.archive)
    writeFileSync(pathOf("database.mmdb.gz"), download)
    writeFileSync(pathOf("release-list.json"), "{}")
    first = commitTree(commitFiles, "--initial-branch=main")
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  type Overrides = {
    commit?: string
    archive?: string
    archiveSum?: string
    download?: string
    downloadSum?: string
    extra?: ReadonlyArray<string>
  }
  const contextArgs = (overrides: Overrides = {}) => [
    inTree("infra", "image", "build.sh"),
    "context",
    "context",
    overrides.commit ?? first,
    overrides.archive ?? "browser.tar.xz",
    overrides.archiveSum ?? sha256(inputs.archive),
    overrides.download ?? "database.mmdb.gz",
    overrides.downloadSum ?? downloadSum,
    ...(overrides.extra ?? [])
  ]
  const environmentWith = (more: Record<string, string>) => ({
    ...gitEnvironment,
    PATH: `${pathOf("bin")}:${process.env.PATH ?? ""}`,
    LOGS: pathOf("logs"),
    ...more
  })
  /** Runs context in `folder`, under umask 027: its status and standard error. */
  const contextWith = (overrides: Overrides = {}, environment: Record<string, string> = {}) => {
    const ran = spawnSync("bash", ["-c", "umask 027 && exec bash \"$0\" \"$@\"", ...contextArgs(overrides)], {
      cwd: folder,
      encoding: "utf8",
      env: environmentWith(environment)
    })
    return { status: ran.status, stderr: ran.stderr }
  }
  const read = (...names: ReadonlyArray<string>) => readFileSync(pathOf(...names), "utf8")
  /** The listing the context's packed package holds, which the stand-in for pack.sh wrote. */
  const packedListing = () => {
    const listed = spawnSync("tar", ["-xzOf", pathOf("context", "xrio.tgz"), "package/files.txt"], { encoding: "utf8" })
    assert.strictEqual(listed.status, 0, listed.stderr)
    return listed.stdout
  }
  /** Whether build.sh asked the package to be packed. */
  const packed = () => readdirSync(pathOf("logs")).includes("pack")
  /** What is left in `folder` beside the files each case starts with. */
  const leftBeside = () =>
    readdirSync(folder).filter((name) =>
      !["tree", "bin", "logs", "browser.tar.xz", "database.mmdb.gz", "release-list.json"].includes(name)
    )

  it("writes the context from the commit, with the database unpacked, and the commit and each input's SHA-256 as the Dockerfile's arguments", () => {
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(
      packedListing(),
      "./package.json: {\"version\":\"0.1.0\"}\n./persona.json: the commit's Persona\n"
    )
    assert.strictEqual(read("context", "Dockerfile"), "the commit's Dockerfile\n")
    assert.strictEqual(read("context", "start.sh"), "the commit's entry point\n")
    // The image's user, neither root nor in root's group, runs it from a file COPY keeps the mode of.
    assert.strictEqual(
      statSync(pathOf("context", "start.sh")).mode & 0o777,
      0o755,
      "start.sh is 0755 whatever the umask"
    )
    assert.strictEqual(read("context", "browser.tar.xz"), inputs.archive)
    assert.strictEqual(read("context", "location-database.mmdb"), inputs.database)
    assert.deepStrictEqual(readdirSync(pathOf("context")).toSorted(), [
      "Dockerfile",
      "browser.tar.xz",
      "build-args",
      "location-database.mmdb",
      "start.sh",
      "xrio.tgz"
    ])
    assert.deepStrictEqual(read("context", "build-args").trimEnd().split("\n"), [
      `XRIO_REVISION=${first}`,
      "XRIO_VERSION=0.1.0",
      `XRIO_PACKAGE_SHA256=${sha256(readFileSync(pathOf("context", "xrio.tgz")))}`,
      `BROWSER_ARCHIVE_SHA256=${sha256(inputs.archive)}`,
      `LOCATION_DATABASE_SHA256=${sha256(inputs.database)}`,
      `LOCATION_DATABASE_DOWNLOAD_SHA256=${downloadSum}`
    ])
    // The workspace installed by the commit's lockfile, in the export, which is gone afterwards.
    const [installed, ...more] = read("logs", "pnpm").trimEnd().split("\n")
    assert.deepStrictEqual(more, [])
    assert.strictEqual(installed, `${pathOf("context", ".export", "source")} install --frozen-lockfile`)
    // The package's folder and the folder it packs into, and nothing more without a release list.
    assert.deepStrictEqual(read("logs", "pack").trimEnd().split("\n"), [
      pathOf("context", ".export", "source", "apps", "xrio"),
      pathOf("context", ".export")
    ])
    assert.deepStrictEqual(leftBeside(), ["context"])
  })

  it("gives the package's build the release list by its whole path, so that the package pins its build", () => {
    const { status, stderr } = contextWith({ extra: ["--release-list", "release-list.json"] })
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(read("logs", "pack").trimEnd().split("\n").slice(2), [
      "--release-list",
      pathOf("release-list.json")
    ])
  })

  it("refuses a release list that is not a file, and another option, before it exports anything", () => {
    for (const extra of [["--release-list", "missing.json"], ["--list", "release-list.json"]]) {
      const { status, stderr } = contextWith({ extra })
      assert.strictEqual(status, 1, extra.join(" "))
      assert.include(stderr, extra[0] === "--list" ? "usage:" : "missing.json is not a file")
      assert.deepStrictEqual(leftBeside(), [])
    }
  })

  it("packs the commit given, not the checkout's HEAD nor its changed files", () => {
    commitTree({ "apps/xrio/persona.json": "a later commit's Persona" })
    writeTree({ "apps/xrio/persona.json": "an uncommitted Persona" })
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(
      packedListing(),
      "./package.json: {\"version\":\"0.1.0\"}\n./persona.json: the commit's Persona\n"
    )
  })

  it("takes the Dockerfile and start.sh from the commit given, not from the checkout's files", () => {
    commitTree({ "infra/image/Dockerfile": "a later commit's Dockerfile\n" })
    writeTree({ "infra/image/start.sh": "an uncommitted entry point\n" })
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(read("context", "Dockerfile"), "the commit's Dockerfile\n")
    assert.strictEqual(read("context", "start.sh"), "the commit's entry point\n")
  })

  it("leaves out of the package every file the commit does not hold, ignored ones included", () => {
    writeFileSync(inTree(".git", "info", "exclude"), "apps/xrio/local-persona.json\n")
    writeTree({
      "apps/xrio/local-persona.json": "an ignored Persona",
      "apps/xrio/dist/built.js": "an earlier build",
      "apps/xrio/extra.json": "an untracked file"
    })
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(
      packedListing(),
      "./package.json: {\"version\":\"0.1.0\"}\n./persona.json: the commit's Persona\n"
    )
  })

  it("checks the package by its own checkout's scanner, so that a commit made before the scanner builds", () => {
    gitIn(inTree(), "rm", "--quiet", "infra/packages/widevine-marks.sh")
    const commit = commitTree({})
    // Back in the checkout build.sh runs from, untracked, as the builder's own; the commit has none.
    writeTree({ "infra/packages/widevine-marks.sh": commitFiles["infra/packages/widevine-marks.sh"] })
    const { status, stderr } = contextWith({ commit })
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(
      packedListing(),
      "./package.json: {\"version\":\"0.1.0\"}\n./persona.json: the commit's Persona\n"
    )
    // A later commit, without the scanner too, whose package names Google's update server: refused all the same.
    writeTree({ "apps/xrio/download.js": "fetch(\"https://update.googleapis.com/service/update2/json\")" })
    gitIn(inTree(), "add", "apps/xrio/download.js")
    gitIn(inTree(), "commit", "--quiet", "--message", "a commit")
    const marked = gitIn(inTree(), "rev-parse", "HEAD")
    rmSync(pathOf("context"), { recursive: true, force: true })
    const refused = contextWith({ commit: marked })
    assert.strictEqual(refused.status, 1, refused.stderr)
    assert.include(refused.stderr, "build.sh: the xrio package holds the Widevine download\n")
  })

  it("refuses a package that holds the Widevine download, whatever widevineShips says, and leaves nothing", () => {
    const commit = commitTree({
      "apps/xrio/download.js": "fetch(\"https://update.googleapis.com/service/update2/json\")"
    })
    const { status, stderr } = contextWith({ commit })
    assert.strictEqual(status, 1, stderr)
    assert.include(stderr, "names update.googleapis.com/service/update2: package/files.txt\n")
    assert.include(stderr, "build.sh: the xrio package holds the Widevine download\n")
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("refuses a commit the checkout does not hold, before it packs anything, and leaves nothing", () => {
    const missing = "0123456789abcdef0123456789abcdef01234567"
    const { status, stderr } = contextWith({ commit: missing })
    assert.strictEqual(status, 1)
    assert.include(stderr, `does not hold the commit ${missing}`)
    assert.isFalse(packed())
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("refuses a folder that is not a Git checkout", () => {
    rmSync(inTree(".git"), { recursive: true, force: true })
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 1)
    assert.include(stderr, "is not a Git checkout")
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("refuses a checkout whose top is above the script's repository folder", () => {
    rmSync(inTree(".git"), { recursive: true, force: true })
    gitIn(folder, "init", "--quiet")
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 1)
    assert.include(stderr, "is not the top of its Git checkout")
  })

  it("exports from the checkout it runs from, whatever repository GIT_DIR names", () => {
    const other = pathOf("other")
    mkdirSync(other)
    gitIn(other, "init", "--quiet")
    const { status, stderr } = contextWith({}, { GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other })
    assert.strictEqual(status, 0, stderr)
    assert.strictEqual(read("context", "Dockerfile"), "the commit's Dockerfile\n")
  })

  it("takes a commit of a repository of SHA-256 objects, by its 64 digits", () => {
    rmSync(inTree(".git"), { recursive: true, force: true })
    const commit = commitTree({}, "--object-format=sha256")
    assert.match(commit, /^[0-9a-f]{64}$/)
    const { status, stderr } = contextWith({ commit })
    assert.strictEqual(status, 0, stderr)
    assert.include(read("context", "build-args"), `XRIO_REVISION=${commit}\n`)
  })

  it("removes its folder and the context when the build fails", () => {
    const { status, stderr } = contextWith({}, { PACK_FAILS: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "the xrio package did not build or pack")
    assert.deepStrictEqual(leftBeside(), [])
  })

  /** Runs context, and ends it with SIGTERM once a stand-in waits: the status it ended with. */
  const contextEndedBySignal = (environment: Record<string, string>) =>
    endedBySignal(contextArgs(), { cwd: folder, env: environmentWith(environment) }, pathOf("logs", "waiting"))

  it("removes the context when a signal ends it while it installs the export", async () => {
    assert.strictEqual(await contextEndedBySignal({ PNPM_WAITS: "1" }), 143)
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("removes the context when a signal ends it while mkdir makes it", async () => {
    assert.strictEqual(await contextEndedBySignal({ MKDIR_WAITS: "context" }), 143)
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("removes the context when a signal ends it while mkdir makes the export's folder", async () => {
    assert.strictEqual(await contextEndedBySignal({ MKDIR_WAITS: pathOf("context", ".export") }), 143)
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("leaves the context folder another run made between its check and its mkdir", () => {
    const { status, stderr } = contextWith({}, { MKDIR_RACED: "context" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "context cannot be made")
    assert.deepStrictEqual(leftBeside(), ["context"])
    assert.deepStrictEqual(readdirSync(pathOf("context")), [])
    assert.isFalse(packed())
  })

  it("refuses a database download that is not gzip, and leaves nothing", () => {
    writeFileSync(pathOf("database.mmdb.gz"), inputs.database)
    const { status, stderr } = contextWith({ downloadSum: sha256(inputs.database) })
    assert.strictEqual(status, 1)
    assert.include(stderr, "does not unpack as gzip")
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("refuses an input whose SHA-256 is not the one given, and keeps no copy of it", () => {
    const { status, stderr } = contextWith({ downloadSum: sha256("another database") })
    assert.strictEqual(status, 1)
    assert.include(stderr, `has the SHA-256 ${downloadSum}, not ${sha256("another database")}`)
    assert.deepStrictEqual(leftBeside(), [])
  })

  it("refuses a sum that is not 64 lowercase hexadecimal digits, before it exports anything", () => {
    for (const sum of [sha256(inputs.archive).toUpperCase(), sha256(inputs.archive).slice(1), "not a sum"]) {
      const { status, stderr } = contextWith({ archiveSum: sum })
      assert.strictEqual(status, 1, sum)
      assert.include(stderr, "is not a SHA-256 of 64 lowercase hexadecimal digits", sum)
      assert.deepStrictEqual(leftBeside(), [], sum)
    }
    assert.isFalse(packed())
  })

  // copy_checked refuses such a path too, but only once the workspace is
  // installed and the package packed, so each case asks that neither the pnpm
  // nor the pack.sh stand-in ran.
  it("refuses a browser archive that is not a file, before it installs or packs anything", () => {
    mkdirSync(pathOf("archive-folder"))
    for (const archive of ["missing.tar.xz", "archive-folder"]) {
      const { status, stderr } = contextWith({ archive })
      assert.strictEqual(status, 1, archive)
      assert.include(stderr, `${archive} is not a file`, archive)
      assert.deepStrictEqual(readdirSync(pathOf("logs")), [], archive)
      assert.deepStrictEqual(leftBeside(), ["archive-folder"], archive)
    }
  })

  it("refuses a database download that is not a file, before it installs or packs anything", () => {
    mkdirSync(pathOf("download-folder"))
    for (const given of ["missing.mmdb.gz", "download-folder"]) {
      const { status, stderr } = contextWith({ download: given })
      assert.strictEqual(status, 1, given)
      assert.include(stderr, `${given} is not a file`, given)
      assert.deepStrictEqual(readdirSync(pathOf("logs")), [], given)
      assert.deepStrictEqual(leftBeside(), ["download-folder"], given)
    }
  })

  it("refuses a commit not given by its full name in lowercase hexadecimal digits, before it makes the folder", () => {
    for (const given of [first.slice(0, 12), first.toUpperCase(), "HEAD", `${first}0`, "v0.1.0"]) {
      const { status, stderr } = contextWith({ commit: given })
      assert.strictEqual(status, 1, given)
      assert.include(stderr, "is not a commit's full name in lowercase hexadecimal digits", given)
      assert.deepStrictEqual(leftBeside(), [], given)
    }
  })

  it("refuses a context folder that exists, and leaves it as it was", () => {
    mkdirSync(pathOf("context"))
    writeFileSync(pathOf("context", "kept"), "kept")
    const { status, stderr } = contextWith()
    assert.strictEqual(status, 1)
    assert.include(stderr, "context exists")
    assert.deepStrictEqual(readdirSync(pathOf("context")), ["kept"])
    assert.isFalse(packed())
  })
})

/**
 * `save`, run from a copy of build.sh in a Git repository made here, whose
 * commit holds a stand-in for check-image.sh, with a stand-in for `docker`
 * first on `PATH` whose image's label names that commit, each logging its
 * arguments one to a line, so that the cases assert each call's exact words.
 * No container runs and nothing is saved by Docker. check-image.sh has its
 * own test, CheckImage.unit.test.ts; the two joined for real, on a built
 * image, need Docker, which the CI runners do not have, and run on the
 * build server instead, where an image is saved for a release: there a good
 * image is saved, and one check-image.sh refuses is not.
 */
// The image's ID and the commit its label names, in the one call save reads them by.
const inspectFormat = "{{.Id}} {{index .Config.Labels \"org.opencontainers.image.revision\"}}"

describe("build.sh save", () => {
  const id = `sha256:${"a".repeat(64)}`
  let commit = ""
  let folder = ""
  const pathOf = (...names: ReadonlyArray<string>) => join(folder, ...names)
  const end = "--end of call--"

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-image-save-"))
    mkdirSync(pathOf("tree", "infra", "image"), { recursive: true })
    mkdirSync(pathOf("bin"))
    writeFileSync(pathOf("tree", "infra", "image", "build.sh"), readFileSync(script))
    mkdirSync(pathOf("tree", "apps", "xrio"), { recursive: true })
    writeFileSync(pathOf("tree", "apps", "xrio", "package.json"), "{\"version\":\"0.1.0\"}\n")
    writeFileSync(
      pathOf("tree", "infra", "image", "check-image.sh"),
      [
        `printf '%s\\n' "the commit's check-image.sh" "$@" '${end}' >> "$LOG"`,
        `if [ -n "\${CHECK_WAITS:-}" ]; then : > "$CHECK_WAITS"; sleep 30; fi`,
        `exit "\${CHECK_STATUS:-0}"`,
        ""
      ].join("\n")
    )
    writeFileSync(
      pathOf("tree", "infra", "image", "check-archive.py"),
      [
        "import os, sys",
        "from pathlib import Path",
        `with open(os.environ["LOG"], "a") as log: print("the commit's check-archive.py", *sys.argv[1:], '${end}', sep="\\n", file=log)`,
        "if os.environ.get('SOURCE_FAILS'): sys.exit(1)",
        "Path(sys.argv[3]).write_text('the source bundle')",
        ""
      ].join("\n")
    )
    gitIn(pathOf("tree"), "init", "--quiet")
    gitIn(pathOf("tree"), "add", "--all")
    gitIn(pathOf("tree"), "commit", "--quiet", "--message", "a commit")
    commit = gitIn(pathOf("tree"), "rev-parse", "HEAD")
    writeFileSync(
      pathOf("bin", "docker"),
      [
        "#!/usr/bin/env bash",
        `printf '%s\\n' docker "$@" '${end}' >> "$LOG"`,
        `if [[ $# == 5 && $1 == image && $2 == inspect && $3 == --format && $4 == ${
          JSON.stringify(inspectFormat)
        } ]]; then`,
        `  [[ -z \${DOCKER_NO_IMAGE:-} ]] || { echo "Error: No such image: $5" >&2; exit 1; }`,
        `  echo "${id} $LABEL"; exit 0`,
        "fi",
        "if [[ $# == 4 && $1 == save && $2 == --output ]]; then",
        `  printf 'part of %s' "$4" > "$3"`,
        `  [[ -z \${DOCKER_SAVE_FAILS:-} ]] || exit 1`,
        `  printf 'the archive of %s' "$4" > "$3"; exit 0`,
        "fi",
        `echo "stand-in docker: a call it does not know" >&2; exit 2`,
        ""
      ].join("\n"),
      { mode: 0o755 }
    )
    writeFileSync(pathOf("xrio.tgz"), "the packed package")
    if (!hasFlock) writeFileSync(pathOf("bin", "flock"), standInFlock, { mode: 0o755 })
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  const saveArgs = (
    dir: string
  ) => [pathOf("tree", "infra", "image", "build.sh"), "save", "xrio:test", pathOf("xrio.tgz"), dir]
  const environmentWith = (env: Record<string, string>) => ({
    ...gitEnvironment,
    LABEL: commit,
    ...env,
    LOG: pathOf("log"),
    // So that the run's lock is the case's own.
    TMPDIR: folder,
    PATH: `${pathOf("bin")}:${process.env.PATH ?? ""}`
  })
  /** Runs save under umask 027: its status, standard error, and each call logged, as its words. */
  const save = (dir: string, env: Record<string, string> = {}) => {
    const ran = spawnSync(realBash, ["-c", "umask 027 && exec \"$0\" \"$@\"", realBash, ...saveArgs(dir)], {
      encoding: "utf8",
      env: environmentWith(env)
    })
    let logged = ""
    try {
      logged = readFileSync(pathOf("log"), "utf8")
    } catch {
      // Nothing was called.
    }
    const calls = logged.split(`${end}\n`).filter((call) => call !== "").map((call) => call.trimEnd().split("\n"))
    return { status: ran.status, stderr: ran.stderr, calls }
  }
  const inspect = ["docker", "image", "inspect", "--format", inspectFormat, "xrio:test"]
  /** The call of the commit's check-image.sh, which names the packed package by its path in `folder`. */
  const checked = () => ["the commit's check-image.sh", id, pathOf("xrio.tgz")]
  const source = (dir: string) => [
    "the commit's check-archive.py",
    "--unpinned",
    "--write-source",
    join(dir, "xrio-image-source.tar.xz"),
    join(dir, "xrio-image.tar.partial"),
    commit,
    "0.1.0"
  ]

  it("checks the image by its ID, and only then saves that ID, readable by every user", () => {
    const dir = pathOf("images", "v0.1.0")
    mkdirSync(pathOf("images"))
    const { calls, status, stderr } = save(dir)
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(calls, [
      inspect,
      checked(),
      ["docker", "save", "--output", join(dir, "xrio-image.tar.partial"), id],
      source(dir)
    ])
    assert.strictEqual(readFileSync(join(dir, "xrio-image.tar"), "utf8"), `the archive of ${id}`)
    assert.strictEqual(readFileSync(join(dir, "xrio-image-source.tar.xz"), "utf8"), "the source bundle")
    assert.throws(() => statSync(join(dir, "xrio-image.tar.partial")))
    // The runner's own user in its container is not this one.
    assert.strictEqual(statSync(dir).mode & 0o777, 0o755)
    assert.strictEqual(statSync(join(dir, "xrio-image.tar")).mode & 0o777, 0o644)
  })

  it("saves nothing, and leaves no folder, when check-image.sh does not pass the image", () => {
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { CHECK_STATUS: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, `check-image.sh of ${commit} did not pass xrio:test`)
    assert.deepStrictEqual(calls, [inspect, checked()])
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })

  it("leaves no folder when a signal ends it while check-image.sh runs", async () => {
    const waiting = pathOf("waiting")
    const status = await endedBySignal(
      saveArgs(pathOf("v0.1.0")),
      { env: environmentWith({ CHECK_WAITS: waiting }) },
      waiting
    )
    assert.strictEqual(status, 143)
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })

  it("leaves no folder when docker save fails", () => {
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { DOCKER_SAVE_FAILS: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "docker save did not save xrio:test")
    assert.strictEqual(calls.length, 3)
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })

  it("leaves no image when saving its source fails", () => {
    const dir = pathOf("v0.1.0")
    const { calls, status, stderr } = save(dir, { SOURCE_FAILS: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "has no verified source bundle")
    assert.deepStrictEqual(calls.at(-1), source(dir))
    assert.throws(() => statSync(dir))
  })

  it("refuses a folder that exists, and one whose parent is no folder, before it asks Docker anything", () => {
    mkdirSync(pathOf("v0.1.0"))
    const existing = save(pathOf("v0.1.0"))
    assert.strictEqual(existing.status, 1)
    assert.include(existing.stderr, "exists")
    assert.deepStrictEqual(existing.calls, [])
    const orphan = save(pathOf("nowhere", "v0.1.0"))
    assert.strictEqual(orphan.status, 1)
    assert.include(orphan.stderr, "is not a folder")
    assert.deepStrictEqual(orphan.calls, [])
  })

  it.runIf(hasFlock)(
    "refuses to run while another run holds the lock, before it asks Docker anything or makes the folder",
    async () => {
      const lock = pathOf("xrio-image-build.lock")
      const held = pathOf("held")
      // One process holds the lock, as another run of image or save does, until the test ends it.
      writeFileSync(lock, "")
      const holder = spawn(realBash, ["-c", "exec 9< \"$0\" && flock 9 && : > \"$1\" && exec sleep 30", lock, held], {
        stdio: "ignore"
      })
      const ended = new Promise((resolve) => holder.on("close", resolve))
      try {
        await waitFor(() => existsSync(held), "flock did not take the lock")
        const { calls, status, stderr } = save(pathOf("v0.1.0"))
        assert.strictEqual(status, 1)
        assert.include(
          stderr,
          `build.sh: another run of build.sh image or save holds ${lock}, so this one did not start`
        )
        assert.deepStrictEqual(calls, [])
        assert.isFalse(existsSync(pathOf("v0.1.0")))
      } finally {
        holder.kill("SIGTERM")
        await ended
      }
    }
  )

  it("refuses an image Docker does not have, before it runs the check", () => {
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { DOCKER_NO_IMAGE: "1" })
    assert.strictEqual(status, 1)
    assert.include(stderr, "Docker has no image xrio:test")
    assert.deepStrictEqual(calls, [inspect])
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })

  it("checks the image with the check-image.sh of the commit its label names, not the checkout's", () => {
    writeFileSync(
      pathOf("tree", "infra", "image", "check-image.sh"),
      `printf '%s\\n' "the checkout's check-image.sh" '${end}' >> "$LOG"\nexit 1\n`
    )
    gitIn(pathOf("tree"), "commit", "--quiet", "--all", "--message", "a later commit")
    const dir = pathOf("v0.1.0")
    const { calls, status, stderr } = save(dir)
    assert.strictEqual(status, 0, stderr)
    assert.deepStrictEqual(calls, [
      inspect,
      checked(),
      ["docker", "save", "--output", join(dir, "xrio-image.tar.partial"), id],
      source(dir)
    ])
  })

  it("refuses an image whose label names no commit, before it makes the folder", () => {
    for (const label of ["<no value>", "HEAD", commit.slice(0, 12)]) {
      rmSync(pathOf("log"), { force: true })
      const { calls, status, stderr } = save(pathOf("v0.1.0"), { LABEL: label })
      assert.strictEqual(status, 1, label)
      assert.include(stderr, `names '${label}' in its label org.opencontainers.image.revision, not a commit`)
      assert.deepStrictEqual(calls, [inspect])
      assert.throws(() => statSync(pathOf("v0.1.0")))
    }
  })

  it("refuses an image whose commit the checkout does not hold, and leaves no folder", () => {
    const missing = "0123456789abcdef0123456789abcdef01234567"
    const { calls, status, stderr } = save(pathOf("v0.1.0"), { LABEL: missing })
    assert.strictEqual(status, 1)
    assert.include(stderr, `does not hold the commit ${missing}`)
    assert.deepStrictEqual(calls, [inspect])
    assert.throws(() => statSync(pathOf("v0.1.0")))
  })
})
