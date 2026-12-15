// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/check-image.sh`, run against a stand-in for `docker` that
 * answers each call from a prepared image: a folder holding the image's
 * user, its entry point and command, and its files under `root/`. The
 * stand-in runs a container's command there, with the image's own programs
 * alone on PATH: the image's entry point, `start.sh` as this checkout holds
 * it; small scripts for `xrio`, `prlimit`, `dpkg-query` and the tools the
 * check only looks for; and, for the programs the check's commands run,
 * scripts that run the real ones, each found before PATH changes. Every
 * path of the image in a container's command, its arguments and its
 * standard input is read under `root/`, so a copyright file there names a
 * license text by its path under `root/` too. The script runs from a copy
 * in a tree of its own, with the files of this checkout it reads, so that
 * the tree's Dockerfile and font list can name the prepared files. This
 * tests the script's checks and what each says, not Docker: it starts no
 * container and no browser. It runs on Linux alone, where the script runs.
 *
 * - It passes the prepared image, making each container under the seccomp
 *   profile beside it, and leaves no container and no folder of its own. A
 *   container made without a core size limit of its own runs at 0, which the
 *   image refuses, so the pass holds the limits the script asks for.
 * - It refuses one broken input for each of its refusals, saying what it
 *   says today: the packed package; the image's user; its tools; the
 *   package installed in it, which holds the Widevine download beside a
 *   clean packed package; each license text; the Engine without a server's key, at a hard core size
 *   limit of 0, and as it serves. A packed package whose notices list no
 *   bundled package is `ThirdPartyNoticesCheck.unit.test.ts`'s, and a call
 *   without its two arguments is no check of an image.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { afterEach, assert, beforeAll, beforeEach, describe, it } from "vitest"
import { creditsMark } from "../infra/image/BrowserCredits.ts"

const checkout = fileURLToPath(new URL("../", import.meta.url))

/** The files of this checkout the script reads, copied into its tree as they are. */
const copied = [
  "infra/image/check-image.sh",
  "infra/image/seccomp.json",
  "infra/image/BrowserCredits.ts",
  "infra/packages/license-files.sh",
  "infra/packages/widevine-marks.sh",
  "apps/xrio/LOCATION_DATABASE_NOTICE.txt"
]

/** The name the image is given by. */
const imageName = "xrio:check"

/** The programs the stand-ins and the image's scripts run, each by the path PATH gives it before the test changes PATH. */
const programs = [
  "bash",
  "sh",
  "env",
  "rm",
  "cat",
  "sha256sum",
  "grep",
  "sort",
  "awk",
  "tar",
  "sleep",
  "timeout"
] as const
type Program = (typeof programs)[number]

/** How long, in seconds, the stand-in for `timeout` lets its command run, whatever limit it was given. */
const timeoutLimit = 2

/**
 * How long, in seconds, the stand-in's `docker wait` waits on a container
 * that runs before it refuses, so that a run whose `docker wait` nothing
 * ends, as without `timeout`, still ends, and fails the case by its calls.
 */
const waitLimit = 20

/**
 * The stand-in for `docker`, run by `bash`. Its state, in
 * `$XRIO_FIXTURE_STATE`: `calls`, one line for each call, with each word as
 * bash's `printf %q` quotes it; `count`, the containers made; and in
 * `containers/`, for each container, its command, its variables and its
 * core size limit, what it wrote if it ran detached, its exit status once it
 * ended, and `running` while it serves, which the image's `xrio` writes. A
 * container runs when it starts, to its end, so a `docker wait` on one that
 * still runs waits, as Docker's does, until `timeout` ends it. A container
 * made without a core size limit of its own gets 0, as a daemon's
 * default-ulimits can set for every container, so that the check holds only
 * by the limits it asks for. It compares each call's words one by one with
 * the calls it knows, and refuses a call or an option it does not know, and
 * a call on a container it did not make, or, for `docker exec`, one that no
 * longer runs.
 */
const standIn = (bash: string) =>
  `#!${bash}
set -u
state=$XRIO_FIXTURE_STATE image=$XRIO_FIXTURE_IMAGE
root=$image/root containers=$XRIO_FIXTURE_STATE/containers

# The words given, each after a space and quoted, so that a word holding
# spaces stays one word in what is written.
words() {
  printf ' %q' "$@"
}

echo "docker$(words "$@")" >> "$state/calls"

refuse() {
  echo "docker stand-in: $1" >&2
  exit 125
}

# The text $1 with each of the image's paths in it read under the prepared root.
in_root() {
  local text=$1 prefix
  for prefix in /licenses/ /opt/xrio/ /usr/local/ /usr/share/ /proc/; do
    text=\${text//"$prefix"/"$root$prefix"}
  done
  printf '%s' "$text"
}

# Refuses a container it did not make, with Docker's error, for rm -f too,
# which Docker may let pass, so that the script removing a container it never
# made fails a case.
made() {
  [[ -e $containers/$1.command ]] || { echo "Error: No such container: $1" >&2; exit 1; }
}

# Runs the arguments as a container of the image runs them: with the
# image's programs alone on PATH and the variables given.
in_image() {
  "$XRIO_FIXTURE_ENV" -i PATH="$root/opt/xrio/bin:$root/usr/local/bin:$root/usr/bin" HOME="$state/home" "$@"
}

# Runs the container $1's command: /bin/sh as the real sh, and any other
# program as a script of the image's, run by it. The core size limit it was
# made with is in XRIO_FIXTURE_CORE, which the image's prlimit reads.
run() {
  local id=$1 command env script=() args=() arg
  mapfile -d '' -t command < "$containers/$id.command"
  mapfile -d '' -t env < "$containers/$id.env"
  [[ \${command[0]} == /bin/sh ]] || script=("$(in_root "\${command[0]}")")
  for arg in "\${command[@]:1}"; do args+=("$(in_root "$arg")"); done
  in_image XRIO_FIXTURE_CONTAINER="$containers/$id" XRIO_FIXTURE_CORE="$(< "$containers/$id.core")" "\${env[@]}" \\
    "$XRIO_FIXTURE_SH" "\${script[@]}" "\${args[@]}"
}

case $1 in
  image)
    (($# == 5)) && [[ $2 == inspect && $3 == --format && $4 == '{{.Config.User}}' && $5 == "$XRIO_FIXTURE_IMAGE_NAME" ]] ||
      refuse "a call it does not know:$(words "$@")"
    "$XRIO_FIXTURE_CAT" "$image/user"
    ;;
  create)
    shift
    env=() core=0 interactive='' entrypoint=''
    while (($#)); do
      case $1 in
        --name | --security-opt | --shm-size | --tmpfs) shift 2 ;;
        --interactive) interactive=1 && shift ;;
        --entrypoint) entrypoint=$2 && shift 2 ;;
        # A variable named alone, which Docker takes from its own environment if it is set there.
        --env) [[ ! -v $2 ]] || env+=("$2=\${!2}") && shift 2 ;;
        --ulimit) [[ $2 == core=* ]] || refuse "a limit it does not know:$(words "$2")"; core=\${2#core=} && shift 2 ;;
        -*) refuse "an option it does not know:$(words "$1")" ;;
        *) break ;;
      esac
    done
    [[ \${1:-} == "$XRIO_FIXTURE_IMAGE_NAME" ]] || { echo "Unable to find image '\${1:-}' locally" >&2; exit 1; }
    shift
    if [[ -n $entrypoint ]]; then command=("$entrypoint" "$@")
    elif (($#)); then command=("$(< "$image/entrypoint")" "$@")
    else command=("$(< "$image/entrypoint")" "$(< "$image/command")")
    fi
    count=$(($(< "$state/count") + 1))
    echo "$count" > "$state/count"
    id=container-$count
    printf '%s\\0' "\${command[@]}" > "$containers/$id.command"
    : > "$containers/$id.env"
    ((\${#env[@]} == 0)) || printf '%s\\0' "\${env[@]}" > "$containers/$id.env"
    echo "$core" > "$containers/$id.core"
    [[ -z $interactive ]] || : > "$containers/$id.interactive"
    echo "$id"
    ;;
  start)
    shift
    attach='' interactive=''
    while [[ $1 == --* ]]; do
      case $1 in
        --attach) attach=1 ;;
        --interactive) interactive=1 ;;
        *) refuse "an option it does not know:$(words "$1")" ;;
      esac
      shift
    done
    (($# == 1)) || refuse "a call it does not know: start$(words "$@")"
    id=$1
    made "$id"
    if [[ -n $attach && -n $interactive && -e $containers/$id.interactive ]]; then
      in_root "$("$XRIO_FIXTURE_CAT")" | run "$id"
    elif [[ -n $attach ]]; then
      run "$id" < /dev/null
    else
      run "$id" > "$containers/$id.logs" 2>&1 < /dev/null
      status=$?
      [[ -e $containers/$id.running ]] || echo "$status" > "$containers/$id.status"
      echo "$id"
    fi
    ;;
  wait)
    (($# == 2)) || refuse "a call it does not know:$(words "$@")"
    made "$2"
    for ((waited = 0; waited < ${waitLimit * 20}; waited++)); do
      [[ -e $containers/$2.running ]] || exec "$XRIO_FIXTURE_CAT" "$containers/$2.status"
      "$XRIO_FIXTURE_SLEEP" 0.05
    done
    refuse "$2 still runs after ${waitLimit} s"
    ;;
  logs)
    (($# == 2)) || refuse "a call it does not know:$(words "$@")"
    made "$2"
    "$XRIO_FIXTURE_CAT" "$containers/$2.logs"
    ;;
  inspect)
    (($# == 4)) && [[ $2 == --format && $3 == '{{.State.Running}}' ]] || refuse "a call it does not know:$(words "$@")"
    made "$4"
    if [[ -e $containers/$4.running ]]; then echo true; else echo false; fi
    ;;
  exec)
    (($# >= 3)) && [[ $2 != -* ]] || refuse "a call it does not know:$(words "$@")"
    made "$2"
    [[ -e $containers/$2.running ]] || { echo "Error response from daemon: container $2 is not running" >&2; exit 1; }
    shift 2
    args=()
    for arg; do args+=("$(in_root "$arg")"); done
    in_image "\${args[@]}"
    ;;
  rm)
    (($# >= 3)) && [[ $2 == -f ]] || refuse "a call it does not know:$(words "$@")"
    shift 2
    for id; do
      [[ $id != -* ]] || refuse "an option it does not know:$(words "$id")"
      made "$id"
    done
    for id; do "$XRIO_FIXTURE_RM" -f -- "$containers/$id".*; done
    ;;
  *)
    refuse "a call it does not know:$(words "$@")"
    ;;
esac
`

/**
 * The stand-in for `timeout`, run by `bash`: it writes its call to
 * `$XRIO_FIXTURE_STATE/calls`, as the stand-in for `docker` writes one, and
 * runs the real `timeout`, at `real`, with its command at a limit of
 * `timeoutLimit` seconds, so that a `docker wait` the script bounds ends
 * within that, not after the script's limit.
 */
const timeoutStandIn = (bash: string, real: string) =>
  `#!${bash}
set -u
echo "timeout$(printf ' %q' "$@")" >> "$XRIO_FIXTURE_STATE/calls"
[[ \${1:-} =~ ^[0-9]+$ ]] || { echo "timeout stand-in: a call it does not know" >&2; exit 125; }
shift
exec '${real}' ${timeoutLimit} "$@"
`

/** A resource pack of Chromium's format 5 holding `resource` alone, as the browser stores one, plain. */
const packOf = (resource: string) => {
  const data = Buffer.from(resource)
  const header = Buffer.alloc(12)
  header.writeUInt32LE(5, 0)
  header.writeUInt8(1, 4)
  header.writeUInt16LE(1, 8)
  const table = Buffer.alloc(12)
  table.writeUInt16LE(1000, 0)
  table.writeUInt32LE(header.length + table.length, 2)
  table.writeUInt32LE(header.length + table.length + data.length, 8)
  return Buffer.concat([header, table, data])
}

/** The page chrome://credits shows, as licenses.py writes it, with one component. */
const credits = `${creditsMark}<!doctype html>\n<title>Credits</title>\n<div class="product">\n`
  + `<span class="title">zlib</span>\n<div class="license">\n<pre>Copyright (C) 1995 Jean-loup Gailly</pre>\n`
  + `</div>\n</div>\n`

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

const rule = "=".repeat(80)

/** The packed package's files, and the image's in the package's folder. */
const packageFiles: Readonly<Record<string, string>> = {
  LICENSE: "The xrio package's license.\n",
  NOTICE: "The xrio package's notice.\n",
  "THIRD_PARTY_NOTICES.txt":
    `Third-party notices\n\n${rule}\neffect 4.1.4\nLicense: MIT\n\n---- LICENSE ----\n\nMIT License\n`,
  "cmaps/LICENSE": "Adobe's license for the character maps.\n",
  "cmaps/78-H.bcmap": "a character map\n"
}

const nodeLicense = "Node.js is licensed for use as follows.\n"

/** The browser's fonts, by file name. */
const fonts: Readonly<Record<string, string>> = {
  "Fixture-Regular.ttf": "a font\n",
  "OFL.txt": "The font's license.\n"
}

/**
 * The installed packages, as `dpkg-query` lists them, and each one's
 * copyright file, by package, naming license texts under
 * /usr/share/common-licenses; gpgv's and gzip's by the names Ubuntu's own
 * files give them, which the check reads as GPL-2 and GFDL-1.3. A package
 * removed with its configuration kept has no copyright file, and the check
 * skips it.
 */
const listed = "ii  base-files\nii  gpgv\nii  gzip\nii  libc6:amd64\nrc  removed\n"
const copyrights: Readonly<Record<string, ReadonlyArray<string>>> = {
  "base-files": ["GPL-2"],
  gpgv: ["GPL-2.0"],
  gzip: ["GPL-3", "GFDL-3"],
  libc6: ["LGPL-2.1"]
}
const commonLicenses = ["GPL-2", "GPL-3", "GFDL-1.3", "LGPL-2.1"]

// On Linux alone: the script checks a linux/amd64 image with Docker there,
// and needs that system's bash, whose mapfile it and the stand-in read
// with, and its sha256sum.
describe.skipIf(process.platform !== "linux")("check-image.sh", () => {
  const real = new Map<Program, string>()
  /** The path PATH gave `name` before the test changed it. */
  const realPath = (name: Program) => real.get(name) ?? ""
  let folder = ""
  const pathOf = (...parts: ReadonlyArray<string>) => join(folder, ...parts)
  const root = () => pathOf("image", "root")
  const packed = () => pathOf("xrio.tgz")
  /** Whether a run packs `package/` first, or gives the script the file at `xrio.tgz` as it is. */
  let packs = true

  /** Writes `text` to the file `path` under the test's folder, with its folders, and the mode given. */
  const put = (path: string, text: string | Buffer, mode = 0o644) => {
    mkdirSync(dirname(pathOf(path)), { recursive: true })
    writeFileSync(pathOf(path), text)
    chmodSync(pathOf(path), mode)
  }
  /** A program of the image's: a script run by the real sh. */
  const program = (path: string, body: string) =>
    put(join("image", "root", path), `#!${realPath("sh")}\n${body}\n`, 0o755)

  /** The image's xrio: `key new` writes a key; `serve` runs `withoutKey` without one, and otherwise `withKey`. */
  const xrio = (withoutKey: string, withKey: string) =>
    program(
      "opt/xrio/bin/xrio",
      [
        `if [ "$1" = key ]; then echo the-server-key > "$3"; exit 0; fi`,
        `if [ -z "\${XRIO_API_KEY:-}" ]; then ${withoutKey}; fi`,
        withKey
      ].join("\n")
    )
  const refusesWithoutKey = `echo "xrio serve: listening on 0.0.0.0 needs a server's key in XRIO_API_KEY" >&2; exit 1`
  const serves = `echo "http://0.0.0.0:8080"\n: > "$XRIO_FIXTURE_CONTAINER.running"`

  /** The Engine's process, as the serving container's /proc gives it. */
  const engineProcess = (uid: string, core: string) => {
    put("image/root/proc/21/status", `Name:\tnode\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`)
    put(
      "image/root/proc/21/limits",
      `Limit                     Soft Limit           Hard Limit           Units     \n`
        + `Max core file size        ${core}                    bytes     \n`
    )
  }

  /** Runs the script on the image and the packed package, the stand-in first on PATH. */
  const run = () => {
    if (packs) {
      const tar = spawnSync(realPath("tar"), ["-czf", packed(), "-C", pathOf("package"), "package"], {
        encoding: "utf8"
      })
      assert.strictEqual(tar.status, 0, tar.stderr)
    }
    const ran = spawnSync(realPath("bash"), [pathOf("tree", "infra", "image", "check-image.sh"), imageName, packed()], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${pathOf("bin")}:${process.env["PATH"] ?? ""}`,
        TMPDIR: pathOf("tmp"),
        XRIO_FIXTURE_STATE: pathOf("state"),
        XRIO_FIXTURE_IMAGE: pathOf("image"),
        XRIO_FIXTURE_IMAGE_NAME: imageName,
        XRIO_FIXTURE_SH: realPath("sh"),
        XRIO_FIXTURE_ENV: realPath("env"),
        XRIO_FIXTURE_CAT: realPath("cat"),
        XRIO_FIXTURE_RM: realPath("rm"),
        XRIO_FIXTURE_SLEEP: realPath("sleep")
      }
    })
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr }
  }

  /**
   * Each call the stand-ins took, in order, as its words: bash reads each
   * line back as its `printf %q` wrote it, and prints the words' count, then
   * each word, each ended by a NUL.
   */
  const calls = (): ReadonlyArray<ReadonlyArray<string>> => {
    const read = spawnSync(
      realPath("bash"),
      [
        "-c",
        "while IFS= read -r line; do eval \"words=($line)\"; printf '%s\\0' \"${#words[@]}\" \"${words[@]}\"; done < \"$1\"",
        "calls",
        pathOf("state", "calls")
      ],
      { encoding: "utf8" }
    )
    assert.strictEqual(read.status, 0, read.stderr)
    const fields = read.stdout.split("\0")
    const taken: Array<ReadonlyArray<string>> = []
    for (let at = 0; at < fields.length - 1; at += 1 + Number(fields[at])) {
      taken.push(fields.slice(at + 1, at + 1 + Number(fields[at])))
    }
    return taken
  }
  /** Each `docker create`, as the words after the options the script's every create gives. */
  const creates = () => {
    const made = calls().filter((call) => call[0] === "docker" && call[1] === "create")
    const prefix = made[0]?.[3]?.replace(/-0$/, "") ?? ""
    assert.match(prefix, /^xrio-image-check-\d+$/)
    return made.map((create, index) => {
      assert.deepStrictEqual(create.slice(0, 10), [
        "docker",
        "create",
        "--name",
        `${prefix}-${index}`,
        "--security-opt",
        `seccomp=${pathOf("tree", "infra", "image", "seccomp.json")}`,
        "--shm-size",
        "2g",
        "--tmpfs",
        "/tmp:size=256m"
      ])
      return create.slice(10)
    })
  }
  /** The ID of the container made with `options`, which the stand-in names by the count of containers made. */
  const madeWith = (options: ReadonlyArray<string>) =>
    `container-${creates().findIndex((create) => isDeepStrictEqual(create, options)) + 1}`

  /** The image as its users start it, by the options after those every create gives. */
  const withoutKey = ["--ulimit", "core=1", imageName]
  const atHardZero = ["--env", "XRIO_API_KEY", "--ulimit", "core=0", imageName]
  const unlimited = ["--env", "XRIO_API_KEY", "--env", "XRIO_RELEASE_CHECK=false", "--ulimit", "core=-1", imageName]
  /** A create that runs one shell command of the check's, its last word, with or without its standard input. */
  const shell = ["--entrypoint", "/bin/sh", imageName, "-c"]
  const shellReading = ["--interactive", ...shell]

  /** What the run left: containers the stand-in holds, and folders the script made. */
  const leftOver = () => [
    ...readdirSync(pathOf("state", "containers")).map((name) => `containers/${name}`),
    ...readdirSync(pathOf("tmp")).map((name) => `tmp/${name}`)
  ]

  beforeAll(() => {
    const found = spawnSync("bash", ["-c", "for name; do type -P \"$name\" || exit 1; done", "resolve", ...programs], {
      encoding: "utf8"
    })
    assert.strictEqual(found.status, 0, `not every one of ${programs.join(", ")} is on PATH`)
    const paths = found.stdout.trimEnd().split("\n")
    for (const [index, name] of programs.entries()) real.set(name, paths[index] ?? "")
  })

  beforeEach(() => {
    folder = mkdtempSync("/tmp/xrio-check-image-")
    packs = true
    // The stand-in writes the prepared root into the image's shell commands as it is, in a quoted string
    // and in a grep pattern, where a period matches itself among other characters. So the folder is under
    // /tmp, which this file, on Linux alone, always has, and not under TMPDIR, which may hold a space or a
    // quote; and the root is held to characters those read as themselves.
    assert.match(root(), /^[\w./-]+$/)
    for (const path of copied) {
      mkdirSync(dirname(pathOf("tree", path)), { recursive: true })
      copyFileSync(join(checkout, path), pathOf("tree", path))
    }
    put("tree/infra/image/Dockerfile", `ARG NODE_LICENSE_SHA256=${sha256(nodeLicense)}\n`)
    put(
      "tree/browser/fonts/sources.txt",
      `# The fonts the image's browser carries.\n${
        Object.entries(fonts).map(([name, text]) => `${name} ${sha256(text)} https://example.com/fonts.zip ${name}\n`)
          .join("")
      }`
    )
    const locationNotice = readFileSync(join(checkout, "apps/xrio/LOCATION_DATABASE_NOTICE.txt"), "utf8")
    for (const [name, text] of Object.entries({ ...packageFiles, "LOCATION_DATABASE_NOTICE.txt": locationNotice })) {
      put(join("package", "package", name), text)
      put(join("image", "root", "opt/xrio/lib/node_modules/xrio-ai", name), text)
    }
    for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.txt", "cmaps/LICENSE"]) {
      put(join("image", "root", "licenses", "xrio", name), readFileSync(pathOf("package", "package", name)))
    }
    for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.html", "xrio-browser.spdx.json"]) {
      const text = `browser ${name}\n`
      put(join("image", "root", "opt", "xrio", "browser", name), text)
      put(join("image", "root", "licenses", "xrio-browser", name), text)
    }

    put("image/user", "10001:10001\n")
    put("image/entrypoint", "/usr/local/bin/xrio-start\n")
    put("image/command", "serve\n")
    put("image/root/licenses/node/LICENSE", nodeLicense)
    put("image/root/licenses/LOCATION_DATABASE_NOTICE.txt", locationNotice)
    put("image/root/opt/xrio/browser/resources.pak", packOf(credits))
    for (const [name, text] of Object.entries(fonts)) put(join("image/root/opt/xrio/browser/xrio_fonts", name), text)
    for (const [name, licenses] of Object.entries(copyrights)) {
      put(
        `image/root/usr/share/doc/${name}/copyright`,
        `Files: *\nLicense: see ${
          licenses.map((license) => `${root()}/usr/share/common-licenses/${license}`).join(" and ")
        }\n`
      )
    }
    for (const license of commonLicenses) put(`image/root/usr/share/common-licenses/${license}`, `${license}'s text.\n`)
    put("image/root/var/lib/dpkg/listed", listed)

    put("image/root/usr/local/bin/xrio-start", readFileSync(join(checkout, "infra/image/start.sh")), 0o755)
    xrio(refusesWithoutKey, serves)
    // The container's hard core size limit, which the stand-in gives: 0 cannot be raised to 1 byte.
    program("usr/bin/prlimit", `[ "\${XRIO_FIXTURE_CORE:-}" != 0 ]`)
    program("usr/bin/dpkg-query", `exec '${realPath("cat")}' '${root()}/var/lib/dpkg/listed'`)
    for (const name of ["Xvfb", "tini"]) program(`usr/bin/${name}`, "exit 0")
    for (const name of ["cat", "sha256sum", "grep", "sort", "awk", "tar"] as const) {
      program(`usr/bin/${name}`, `exec '${realPath(name)}' "$@"`)
    }
    program("usr/local/bin/node", `exec '${process.execPath}' "$@"`)
    // tini, the container's first process, runs xrio serve, the Engine, and the browser's crash handler.
    put("image/root/proc/1/task/1/children", "21 34 ")
    put("image/root/proc/21/cmdline", "/usr/local/bin/node\0/opt/xrio/bin/xrio\0serve\0")
    put("image/root/proc/34/cmdline", "/opt/xrio/browser/chrome_crashpad_handler\0--monitor-self\0")
    engineProcess("10001", "1                    1")

    put("bin/docker", standIn(realPath("bash")), 0o755)
    // So that the script's wait of up to 60 s, a second at a time, for the Engine to say it listens takes no time.
    put("bin/sleep", `#!${realPath("sh")}\nexit 0\n`, 0o755)
    put("bin/timeout", timeoutStandIn(realPath("bash"), realPath("timeout")), 0o755)
    put("state/count", "0\n")
    mkdirSync(pathOf("state", "containers"))
    mkdirSync(pathOf("state", "home"))
    mkdirSync(pathOf("tmp"))
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it("passes the prepared image, each container under the profile beside it, and leaves nothing", () => {
    const ran = run()
    assert.strictEqual(ran.status, 0, ran.stderr)
    assert.strictEqual(ran.stdout.split("\n").at(-2), `check-image.sh: ${imageName} passed`)
    assert.deepStrictEqual(calls().filter((call) => call[1] === "image"), [
      ["docker", "image", "inspect", "--format", "{{.Config.User}}", imageName]
    ])
    const options = creates()
    const shells = options.filter((create) =>
      [shell, shellReading].some((form) => isDeepStrictEqual(create.slice(0, -1), form))
    )
    assert.isAbove(shells.length, 0)
    // The image as its users start it: without a server's key, at 1 byte; with one, at a hard limit of 0; and with
    // one and no limit, so that the Engine's own limit of 1 byte shows the image lowers an unlimited one.
    assert.deepStrictEqual(options.filter((create) => !shells.includes(create)), [withoutKey, atHardZero, unlimited])
    assert.deepStrictEqual(leftOver(), [])
  })

  /**
   * Each broken input, made by `breaks` on the prepared one, the start of
   * what the script says of it, and, where it waits on a container that does
   * not end, each container it waited on, by the options it was made with.
   */
  const refusals: ReadonlyArray<{
    name: string
    breaks: () => void
    says: () => string
    waitsOn?: ReadonlyArray<ReadonlyArray<string>>
  }> = [
    {
      name: "a missing browser SPDX document in /licenses",
      breaks: () => rmSync(pathOf("image/root/licenses/xrio-browser/xrio-browser.spdx.json")),
      says: () => "/licenses/xrio-browser/xrio-browser.spdx.json is missing or empty"
    },
    {
      name: "a different browser notice in /licenses",
      breaks: () => put("image/root/licenses/xrio-browser/THIRD_PARTY_NOTICES.html", "a different build's notices"),
      says: () => "/licenses/xrio-browser/THIRD_PARTY_NOTICES.html is not the installed browser's"
    },
    {
      name: "a different command notice in /licenses",
      breaks: () => put("image/root/licenses/xrio/THIRD_PARTY_NOTICES.txt", "a different package's notices"),
      says: () => "/licenses/xrio/THIRD_PARTY_NOTICES.txt is not package/THIRD_PARTY_NOTICES.txt"
    },
    {
      name: "a missing character-map license in /licenses",
      breaks: () => rmSync(pathOf("image/root/licenses/xrio/cmaps/LICENSE"), { force: true }),
      says: () => "the image has no /licenses/xrio/cmaps/LICENSE"
    },
    {
      name: "a different character-map license in /licenses",
      breaks: () => put("image/root/licenses/xrio/cmaps/LICENSE", "a different license"),
      says: () => "/licenses/xrio/cmaps/LICENSE is not package/cmaps/LICENSE"
    },
    {
      name: "a packed package without its NOTICE",
      breaks: () => rmSync(pathOf("package/package/NOTICE")),
      says: () => `${packed()} holds no package/NOTICE, or it is empty, which the xrio package holds`
    },
    {
      name: "a packed package that holds the Widevine download",
      breaks: () =>
        put("package/package/dist/main.js", "fetch(\"https://update.googleapis.com/service/update2/json\")\n"),
      says: () => `${packed()} holds the Widevine download, which no image may`
    },
    {
      name: "a packed package that is no archive",
      breaks: () => {
        packs = false
        put("xrio.tgz", "not an archive\n")
      },
      says: () => `${packed()} cannot be unpacked`
    },
    {
      name: "a packed package with character maps and without their license",
      breaks: () => rmSync(pathOf("package/package/cmaps/LICENSE")),
      says: () => `${packed()} holds no package/cmaps/LICENSE, or it is empty, which the xrio package holds`
    },
    {
      name: "an image run as root",
      breaks: () => put("image/user", "0:0\n"),
      says: () => "the image runs as '0:0', not as a user named by a number other than 0"
    },
    {
      name: "an image whose installed package holds the Widevine download, beside a clean packed package",
      breaks: () =>
        put(
          "image/root/opt/xrio/lib/node_modules/xrio-ai/dist/main.js",
          "fetch(\"https://update.googleapis.com/service/update2/json\")\n"
        ),
      says: () => "the image's /opt/xrio/lib/node_modules/xrio-ai holds the Widevine download, which no image may"
    },
    {
      name: "an image whose installed package cannot be copied out of it",
      breaks: () => program("usr/bin/tar", "echo 'tar: xrio-ai: Cannot open' >&2; exit 2"),
      says: () => "/opt/xrio/lib/node_modules/xrio-ai cannot be copied out of the image: tar: xrio-ai: Cannot open"
    },
    {
      name: "an image without Xvfb",
      breaks: () => rmSync(pathOf("image/root/usr/bin/Xvfb")),
      says: () => "a tool is missing"
    },
    {
      name: "a Dockerfile that pins no Node.js license",
      breaks: () => put("tree/infra/image/Dockerfile", "FROM scratch\n"),
      says: () => "the Dockerfile beside this script does not pin NODE_LICENSE_SHA256 once"
    },
    {
      name: "an image whose Node.js license is not the file pinned",
      breaks: () => put("image/root/licenses/node/LICENSE", "Another license.\n"),
      says: () => "/licenses/node/LICENSE is missing, or is not the file NODE_LICENSE_SHA256 pins: "
    },
    {
      name: "an image whose location database credit is another",
      breaks: () => put("image/root/licenses/LOCATION_DATABASE_NOTICE.txt", "Another credit.\n"),
      says: () =>
        "/licenses/LOCATION_DATABASE_NOTICE.txt is not apps/xrio/LOCATION_DATABASE_NOTICE.txt as this checkout holds it"
    },
    {
      name: "an image without the character maps' license in the package's folder",
      breaks: () => rmSync(pathOf("image/root/opt/xrio/lib/node_modules/xrio-ai/cmaps/LICENSE")),
      says: () => "the image has no /opt/xrio/lib/node_modules/xrio-ai/cmaps/LICENSE"
    },
    {
      name: "an image whose package NOTICE is not the packed package's",
      breaks: () => put("image/root/opt/xrio/lib/node_modules/xrio-ai/NOTICE", "Another notice.\n"),
      says: () => `/opt/xrio/lib/node_modules/xrio-ai/NOTICE is not package/NOTICE of ${packed()}`
    },
    {
      name: "a browser whose resource pack holds no credits",
      breaks: () => put("image/root/opt/xrio/browser/resources.pak", packOf("<!doctype html>\n<title>Other</title>\n")),
      says: () => "the browser's credits are missing: "
    },
    {
      name: "a font list that names no file",
      breaks: () => put("tree/browser/fonts/sources.txt", "# The fonts the image's browser carries.\n"),
      says: () => "browser/fonts/sources.txt names no file"
    },
    {
      name: "a browser font that is not the file the list names",
      breaks: () => put("image/root/opt/xrio/browser/xrio_fonts/OFL.txt", "Another license.\n"),
      says: () => "the browser's fonts are not each file browser/fonts/sources.txt names: "
    },
    {
      name: "an installed package without its copyright file",
      breaks: () => rmSync(pathOf("image/root/usr/share/doc/gzip/copyright")),
      says: () => `a package's license text is missing: gzip: ${root()}/usr/share/doc/gzip/copyright is not a readable`
    },
    {
      name: "a license text a copyright file names, empty",
      breaks: () => put("image/root/usr/share/common-licenses/LGPL-2.1", ""),
      says: () => `a package's license text is missing: libc6:amd64: ${root()}/usr/share/doc/libc6/copyright names `
    },
    {
      name: "an image in which dpkg lists no package",
      breaks: () => put("image/root/var/lib/dpkg/listed", ""),
      says: () => "dpkg lists no package"
    },
    {
      name: "an Engine that serves without a server's key",
      breaks: () => xrio(serves, serves),
      says: () => "xrio serve without a server's key had not ended after 60 s",
      waitsOn: [withoutKey]
    },
    {
      name: "an Engine that ends with 0 without a server's key",
      breaks: () => xrio(`echo "xrio serve: XRIO_API_KEY is not set"; exit 0`, serves),
      says: () => "xrio serve started on 0.0.0.0 without a server's key"
    },
    {
      name: "an Engine that ends without a server's key, naming no variable",
      breaks: () => xrio(`echo "xrio serve: refused" >&2; exit 1`, serves),
      says: () => "xrio serve without a server's key ended with 1, without naming XRIO_API_KEY: "
    },
    {
      name: "an entry point that runs xrio at a hard core size limit of 0",
      breaks: () => program("usr/local/bin/xrio-start", `exec xrio "$@"`),
      says: () => "the image at a hard core size limit of 0 had not ended after 60 s",
      waitsOn: [withoutKey, atHardZero]
    },
    {
      name: "an entry point that ends at a hard core size limit of 0 without saying how to start it",
      breaks: () => program("usr/local/bin/xrio-start", `prlimit --core=1:1 || exit 1\nexec xrio "$@"`),
      // It wrote nothing, so the line ends at the colon.
      says: () => "the image at a hard core size limit of 0 ended with 1, without asking for --ulimit core=1:"
    },
    {
      name: "an entry point that starts xrio serve at a hard core size limit of 0, and then asks for another",
      breaks: () =>
        program(
          "usr/local/bin/xrio-start",
          `if prlimit --core=1:1; then exec xrio "$@"; fi\necho "http://0.0.0.0:8080"\n`
            + `echo "start the container with --ulimit core=1" >&2\nexit 1`
        ),
      says: () => "the image at a hard core size limit of 0 started xrio serve"
    },
    {
      name: "an Engine that runs and never says it listens",
      breaks: () => xrio(refusesWithoutKey, `echo "xrio serve: starting"\n: > "$XRIO_FIXTURE_CONTAINER.running"`),
      says: () => "xrio serve did not say it listens on 0.0.0.0:8080 within 60 s: xrio serve: starting"
    },
    {
      name: "an Engine that ends with a server's key",
      breaks: () => xrio(refusesWithoutKey, `echo "xrio serve: the browser did not start" >&2; exit 1`),
      says: () => "xrio serve ended: "
    },
    {
      name: "a container whose first process runs no xrio serve",
      breaks: () => put("image/root/proc/1/task/1/children", "34 "),
      says: () => "no child of the container's first process runs xrio serve"
    },
    {
      name: "an Engine that runs as root",
      breaks: () => engineProcess("0", "1                    1"),
      says: () => "the Engine runs as user 0, not the image's 10001"
    },
    {
      name: "an Engine without a core size limit",
      breaks: () => engineProcess("10001", "unlimited            unlimited"),
      says: () => "the Engine's core size limit, soft and hard, is 'unlimited unlimited', not '1 1'"
    }
  ]

  for (const { name, breaks, says, waitsOn } of refusals) {
    it(`refuses ${name}, saying so, and leaves nothing`, () => {
      breaks()
      const ran = run()
      assert.strictEqual(ran.status, 1, ran.stderr)
      const said = ran.stderr.trimEnd().split("\n").find((line) => line.startsWith("check-image.sh: ")) ?? ran.stderr
      assert.isTrue(said.startsWith(`check-image.sh: ${says()}`), said)
      if (waitsOn !== undefined) {
        // Each wait the script bounds at 60 s, the last one ended by that bound.
        assert.deepStrictEqual(
          calls().filter((call) => call[0] === "timeout"),
          waitsOn.map((options) => ["timeout", "60", "docker", "wait", madeWith(options)])
        )
      }
      assert.deepStrictEqual(leftOver(), [])
    })
  }

  it("refuses a packed package that holds the Widevine download before it asks Docker anything, naming the file", () => {
    put("package/package/dist/main.js", "fetch(\"https://update.googleapis.com/service/update2/json\")\n")
    const ran = run()
    assert.strictEqual(ran.status, 1, ran.stderr)
    assert.include(ran.stderr, "names update.googleapis.com/service/update2: package/dist/main.js")
    const asked = existsSync(pathOf("state", "calls")) ? calls() : []
    assert.deepStrictEqual(asked.filter((call) => call[0] === "docker"), [])
  })
})
