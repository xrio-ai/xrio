// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `infra/image/test-in-image.sh`, run against a stand-in for `docker` that
 * records what it is asked and keeps images, their names and containers as
 * files, removing an image as Docker does: by its last name only once no
 * container holds it, and by its ID only when no container holds it and no
 * more than one name is on it. The script runs from a copy in a Git tree of
 * its own, so that it packs a file, not this checkout, and needs no `.git`
 * here. This tests the script's steps and names, not Docker.
 *
 * - The command runs in a container at a core size limit of 1 byte, as the
 *   image's users are told to start it, and the script exits with its status.
 * - Two runs at once, given one image by Docker's cache, each keep it until
 *   their own end, whether the second runs while the first's build ends or
 *   while its command runs; and no run leaves an image or a container.
 * - A removal Docker refuses is said, and the exit status stays the
 *   command's.
 * - An image given by its ID is refused before Docker is asked anything.
 */
import { spawnSync } from "node:child_process"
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
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, assert, beforeEach, describe, it } from "vitest"

const imageFolder = fileURLToPath(new URL("../infra/image/", import.meta.url))

/** The ID every build gets, as Docker's cache gives one ID to two builds of the same files. */
const imageId = `sha256:${"ab".repeat(32)}`

/**
 * The stand-in for `docker`. Its state, in `$XRIO_FIXTURE_STATE`: `calls`,
 * one line per call; `images/<ID>`; `names/<name>`, holding its image's ID;
 * `containers/<ID>`, holding its image's ID. `XRIO_FIXTURE_STATUS` is the
 * command's exit status, `XRIO_FIXTURE_REFUSE_RMI` refuses every `rmi`, and
 * `XRIO_FIXTURE_DURING`, `build` or `attach`, runs the script a second time
 * from that step, its status written to `second-status`.
 */
const standIn = `#!/usr/bin/env bash
set -u
state=$XRIO_FIXTURE_STATE
echo "docker $*" >> "$state/calls"
mkdir -p "$state/images" "$state/names" "$state/containers"

# Runs the script again, as a second run beside this one, if this step is the one named.
second_run_at() {
  [[ \${XRIO_FIXTURE_DURING:-} == "$1" ]] || return 0
  env -u XRIO_FIXTURE_DURING XRIO_FIXTURE_STATUS=0 bash "$XRIO_FIXTURE_SCRIPT" xrio:test the-second-command \\
    < /dev/null > /dev/null 2>> "$state/second-stderr"
  echo $? > "$state/second-status"
}

# Whether a container holds the image $1.
held() { grep -qxF -- "$1" "$state"/containers/* 2> /dev/null; }

case $1 in
  build)
    cat > /dev/null
    touch "$state/images/$XRIO_FIXTURE_IMAGE_ID"
    args=("$@")
    for ((i = 0; i < \${#args[@]}; i++)); do
      [[ \${args[i]} != --tag ]] || echo "$XRIO_FIXTURE_IMAGE_ID" > "$state/names/\${args[i + 1]}"
    done
    echo "$XRIO_FIXTURE_IMAGE_ID"
    second_run_at build
    ;;
  create)
    args=("$@") ref=''
    for ((i = 0; i < \${#args[@]}; i++)); do
      [[ \${args[i]} != --entrypoint ]] || ref=\${args[i + 2]}
    done
    if [[ -f $state/names/$ref ]]; then id=$(cat "$state/names/$ref")
    elif [[ -f $state/images/$ref ]]; then id=$ref
    else echo "Error: No such image: $ref" >&2; exit 1
    fi
    container=container-$BASHPID
    echo "$id" > "$state/containers/$container"
    echo "$container"
    ;;
  start)
    second_run_at attach
    exit "\${XRIO_FIXTURE_STATUS:-0}"
    ;;
  rm)
    rm -f -- "$state/containers/\${!#}"
    ;;
  rmi)
    ref=\${!#}
    [[ -z \${XRIO_FIXTURE_REFUSE_RMI:-} ]] || { echo "Error response from daemon: refused" >&2; exit 1; }
    if [[ -f $state/names/$ref ]]; then
      id=$(cat "$state/names/$ref")
      rm -- "$state/names/$ref"
      grep -qxF -- "$id" "$state"/names/* 2> /dev/null || held "$id" || rm -f -- "$state/images/$id"
    elif [[ -f $state/images/$ref ]]; then
      if held "$ref"; then echo "Error response from daemon: conflict: $ref is used by a container" >&2; exit 1; fi
      names=$(grep -lxF -- "$ref" "$state"/names/* 2> /dev/null | wc -l)
      ((names <= 1)) || { echo "Error response from daemon: conflict: $ref has $names names" >&2; exit 1; }
      rm -f -- "$state/images/$ref" $(grep -lxF -- "$ref" "$state"/names/* 2> /dev/null)
    else
      echo "Error: No such image: $ref" >&2; exit 1
    fi
    ;;
esac
`

describe("test-in-image.sh", () => {
  let folder = ""
  const pathOf = (...parts: ReadonlyArray<string>) => join(folder, ...parts)
  const script = () => pathOf("tree", "infra", "image", "test-in-image.sh")

  /** Runs the script with the image and the command given, the stand-in first on PATH. */
  const run = (image: string, environment: Record<string, string> = {}) => {
    const ran = spawnSync("bash", [script(), image, "pnpm", "test:integration"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${pathOf("bin")}:${process.env["PATH"] ?? ""}`,
        XRIO_FIXTURE_STATE: pathOf("state"),
        XRIO_FIXTURE_SCRIPT: script(),
        XRIO_FIXTURE_IMAGE_ID: imageId,
        ...environment
      }
    })
    return { status: ran.status, stderr: ran.stderr }
  }

  const calls = () => {
    const file = pathOf("state", "calls")
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : []
  }
  /** What the stand-in holds at the end: images, names and containers. */
  const leftOver = () =>
    ["images", "names", "containers"].flatMap((kind) => {
      const dir = pathOf("state", kind)
      return existsSync(dir) ? readdirSync(dir).map((name) => `${kind}/${name}`) : []
    })

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "xrio-test-in-image-"))
    mkdirSync(pathOf("tree", "infra", "image"), { recursive: true })
    for (const file of ["test-in-image.sh", "seccomp.json"]) {
      copyFileSync(join(imageFolder, file), pathOf("tree", "infra", "image", file))
    }
    writeFileSync(pathOf("tree", "README.md"), "a file to pack\n")
    const git = spawnSync("bash", ["-c", "git init -q && git add -A"], { cwd: pathOf("tree"), encoding: "utf8" })
    assert.strictEqual(git.status, 0, git.stderr)
    mkdirSync(pathOf("bin"))
    mkdirSync(pathOf("state"))
    writeFileSync(pathOf("bin", "docker"), standIn)
    chmodSync(pathOf("bin", "docker"), 0o755)
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it("runs the command in a container at a core size limit of 1 byte, exits with its status, and leaves nothing", () => {
    for (const status of [0, 3]) {
      rmSync(pathOf("state", "calls"), { force: true })
      const ran = run("xrio:test", { XRIO_FIXTURE_STATUS: String(status) })
      assert.strictEqual(ran.status, status, ran.stderr)
      const create = calls().find((call) => call.startsWith("docker create "))
      assert.isDefined(create)
      assert.include(create, " --ulimit core=1 ")
      assert.include(create, " --entrypoint pnpm xrio-image-test:")
      assert.deepStrictEqual(leftOver(), [])
    }
  })

  for (const during of ["build", "attach"]) {
    it(`keeps one image for two runs at once, the second run while the first's ${during} step runs`, () => {
      const ran = run("xrio:test", { XRIO_FIXTURE_DURING: during })
      assert.strictEqual(ran.status, 0, ran.stderr)
      assert.strictEqual(
        readFileSync(pathOf("state", "second-status"), "utf8").trim(),
        "0",
        readFileSync(pathOf("state", "second-stderr"), "utf8")
      )
      const names = calls()
        .filter((call) => call.startsWith("docker rmi "))
        .map((call) => call.split(" ").at(-1))
      assert.strictEqual(names.length, 2)
      assert.notStrictEqual(names[0], names[1])
      for (const name of names) assert.match(name ?? "", /^xrio-image-test:\d+-\d+$/)
      assert.deepStrictEqual(leftOver(), [])
    })
  }

  it("says a removal Docker refuses, and exits with the command's status", () => {
    for (const status of [0, 3]) {
      const ran = run("xrio:test", { XRIO_FIXTURE_STATUS: String(status), XRIO_FIXTURE_REFUSE_RMI: "1" })
      assert.strictEqual(ran.status, status, ran.stderr)
      assert.match(ran.stderr, /test-in-image\.sh: xrio-image-test:\d+-\d+ was not removed/)
    }
  })

  it("refuses an image given by its ID before it asks Docker anything", () => {
    for (const image of [imageId, "ab".repeat(32), "abababababab"]) {
      const ran = run(image)
      assert.strictEqual(ran.status, 2, image)
      assert.include(ran.stderr, "give the image by its name, not its ID", image)
      assert.deepStrictEqual(calls(), [], image)
    }
  })
})
