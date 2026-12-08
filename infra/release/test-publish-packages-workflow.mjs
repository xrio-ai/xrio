// SPDX-License-Identifier: AGPL-3.0-only
// Holds the manual release gate and the jobs that can request an OIDC token.
// No workflow or registry is invoked.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { parse } from "yaml"
import { commandText } from "../ci-runner/shell-commands.mjs"
import { stringsOf } from "./fixtures/workflow-values.mjs"

const directory = new URL("../../.github/workflows/", import.meta.url)
const manual = "publish-packages.yml"
const source = readFileSync(new URL(manual, directory), "utf8")
const workflow = parse(source)
assert.deepEqual(workflow.on, {
  workflow_dispatch: {
    inputs: {
      tag: { description: "Published stable release tag (vMAJOR.MINOR.PATCH)", required: true, type: "string" }
    }
  }
})
assert.deepEqual(workflow.permissions, {})
assert.deepEqual(workflow.concurrency, { group: "publish-packages", "cancel-in-progress": false })
assert.equal(workflow.env, undefined)

assert.deepEqual(Object.keys(workflow.jobs), ["publish"])
const job = workflow.jobs.publish
assert.equal(
  job.if,
  [
    "github.event_name == 'workflow_dispatch'",
    "github.repository == 'xrio-dev/xrio'",
    "github.event.repository.visibility == 'public'",
    "github.ref == 'refs/heads/main'",
    "github.actor_id == '107770894'",
    "github.triggering_actor == github.actor"
  ].join(" && ")
)
assert.equal(job["runs-on"], "ubuntu-24.04")
assert.deepEqual(job.permissions, { attestations: "read", contents: "read", "id-token": "write" })
assert.equal(job.env, undefined)
assert.equal(job.environment, "package-publishing")

const input = "${{ inputs.tag }}"
const npm = "${{ secrets.NPM_TOKEN }}"
const pypi = "${{ secrets.PYPI_TOKEN }}"
const token = "${{ github.token }}"
const [checkRef, checkout, node, prepare, python, stageNpm, publishPyPI] = job.steps
assert.equal(job.steps.length, 7)
assert.equal(checkRef.run, "[[ $GITHUB_REF == refs/heads/main ]]")
for (const [ref, status] of [["refs/heads/main", 0], ["refs/heads/Main", 1], ["refs/tags/main", 1]]) {
  assert.equal(spawnSync("bash", ["-c", checkRef.run], { env: { GITHUB_REF: ref } }).status, status)
}
assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/u)
assert.deepEqual(checkout.with, { "fetch-depth": 0, "persist-credentials": false })
assert.equal(
  node.run,
  [
    "bash infra/release/install-node-runtime.sh \"$RUNNER_TEMP/node\"",
    "echo \"$RUNNER_TEMP/node/bin\" >>\"$GITHUB_PATH\"",
    ""
  ].join("\n")
)
assert.deepEqual(prepare.env, { GITHUB_TOKEN: token, TAG: input })
assert.equal(
  prepare.run,
  "bash infra/release/prepare-package-publish.sh \"$GITHUB_REPOSITORY\" \"$TAG\" \"$RUNNER_TEMP/packages\""
)
assert.equal(python.run, "bash infra/release/install-python.sh")
assert.deepEqual(stageNpm.env, { TAG: input })
assert.match(stageNpm.run, /^bash infra\/release\/publish-npm\.sh "\$TAG" "\$RUNNER_TEMP\/packages"$/u)
const npmCommands = commandText(readFileSync(new URL("publish-npm.sh", import.meta.url), "utf8"))
assert.ok(!/\bnpm\s+publish\b/u.test(npmCommands), "npm archives must wait for staged approval")
assert.ok(
  /\bnpm\s+stage\s+publish\s+"\$archive"\s+--tag="\$tag"/u.test(npmCommands),
  "stage the checked archive with its tag"
)
assert.equal(stageNpm.name, "Stage the npm archives")
assert.deepEqual(publishPyPI.env, { TAG: input })
assert.match(publishPyPI.run, /uv --no-config publish --trusted-publishing always --no-attestations/u)
assert.match(publishPyPI.run, /cd "\$RUNNER_TEMP\/packages"/u)
assert.match(
  publishPyPI.run,
  /--publish-url https:\/\/upload\.pypi\.org\/legacy\/ --check-url https:\/\/pypi\.org\/simple\//u
)
assert.match(publishPyPI.run, /"xrio-\$version-py3-none-any\.whl" "xrio-\$version\.tar\.gz"\n$/u)
function runPyPI(tag) {
  return spawnSync("bash", [
    "-e",
    "-c",
    `
    cd() { :; }
    uv() { printf '%s\\n' "\${@:10}"; }
    ${publishPyPI.run}
  `
  ], {
    env: { PATH: process.env.PATH, TAG: tag, RUNNER_TEMP: "/unused" },
    encoding: "utf8"
  })
}
const stablePyPI = runPyPI("v0.1.0")
assert.equal(stablePyPI.status, 0, stablePyPI.stderr)
assert.deepEqual(stablePyPI.stdout.trim().split("\n"), ["xrio-0.1.0-py3-none-any.whl", "xrio-0.1.0.tar.gz"])
const invalidTags = readFileSync(new URL("./fixtures/invalid-package-tags.txt", import.meta.url), "utf8").trimEnd()
  .split("\n")
for (const tag of invalidTags) {
  const refused = runPyPI(tag)
  assert.equal(refused.status, 1, tag)
  assert.equal(refused.stdout, "", tag)
}
assert.doesNotMatch(source, /\bsecrets\b/iu)
assert.ok(job.steps.every((step) => step.if === undefined && step["continue-on-error"] === undefined))
assert.equal(job["continue-on-error"], undefined)

// Read both the source and decoded YAML. Reusable workflow jobs must
// neither name a registry secret nor forward the whole secrets context.
const registrySecret = /\b(?:NPM_TOKEN|PYPI_TOKEN)\b/iu
const allSecrets = /\btoJSON\s*\(\s*(?:\(\s*)*secrets\s*\)|\bsecrets\s*(?::\s*inherit|(?:\)\s*)*\.\s*\*)/iu
// GitHub expression strings use single quotes, doubled to escape a quote.
// Requiring a literal key keeps each referenced secret visible to this check.
const computedSecret = /\bsecrets\s*(?:\)\s*)*\[(?!\s*'(?:[^']|'')*'\s*\])/iu
const inheritsSecrets = (entry) =>
  Object.entries(entry ?? {}).some(([key, value]) =>
    key.toLowerCase() === "secrets" && typeof value === "string" && value.trim().toLowerCase() === "inherit"
  )

const exposesRegistrySecret = (text, definition) => {
  const decoded = stringsOf(definition).join("\n")
  return [text, decoded].some((read) => registrySecret.test(read) || allSecrets.test(read) || computedSecret.test(read))
    || [definition, ...Object.values(definition?.jobs ?? {})].some(inheritsSecrets)
}

const grantsOidc = (permissions) => permissions === "write-all" || permissions?.["id-token"] === "write"
// The two attest jobs already need GitHub OIDC to sign release attestations.
const oidcJobs = new Map([[manual, "publish"], ["package-release.yml", "attest"], ["release.yml", "attest"]])
const unexpectedOidcGrant = (name, definition) =>
  grantsOidc(definition.permissions)
  || Object.entries(definition.jobs ?? {}).some(([id, entry]) =>
    id !== oidcJobs.get(name) && grantsOidc(entry.permissions)
  )

for (const name of readdirSync(directory).filter((file) => /\.ya?ml$/u.test(file))) {
  const text = readFileSync(new URL(name, directory), "utf8")
  const definition = parse(text, { merge: true })
  assert.equal(exposesRegistrySecret(text, definition), false, `${name} exposes a registry secret`)
  assert.equal(unexpectedOidcGrant(name, definition), false, `${name} grants OIDC outside an allowed job`)
}

const other = "ci.yml"
const elsewhere = [
  [other, "env:\n  TOKEN: " + npm],
  [other, "jobs:\n  test:\n    env:\n      TOKEN: " + pypi],
  [other, "jobs:\n  test:\n    steps:\n      - env:\n          TOKEN: ${{ secrets['pypi_token'] }}"],
  [other, "env:\n  TOKEN: \"${{ secrets.NPM_\\u0054OKEN }}\""],
  [other, "jobs:\n  reuse:\n    'secrets': 'inherit'"],
  [other, "env:\n  TOKENS: ${{ toJSON(secrets) }}"],
  [other, "jobs:\n  test:\n    env:\n      TOKEN: ${{ secrets[vars.X] }}"],
  [other, "env:\n  TOKEN: ${{ (SeCrEtS) [ format('PREFIX_{0}', vars.X) ] }}"],
  [other, "env:\n  TOKEN: \"${{ secrets\\u005bvars.X] }}\""],
  [other, "env:\n  TOKENS: ${{ ToJson ( ( secrets ) ) }}"],
  [other, "env:\n  TOKENS: ${{ join(secrets.*, ',') }}"],
  [other, "env:\n  TOKENS: \"${{ join((SeCrEtS)\\u002e *, ',') }}\""],
  [manual, source + "\nenv:\n  TOKEN: " + pypi],
  [manual, source.replace("    runs-on:", "    env:\n      TOKEN: " + npm + "\n    runs-on:")]
]
for (const [name, text] of elsewhere) {
  assert.equal(exposesRegistrySecret(text, parse(text)), true, name + "\n" + text)
}
const otherSecret = "env:\n  TOKEN: ${{ secrets [ 'OTHER_TOKEN' ] }}"
assert.equal(exposesRegistrySecret(otherSecret, parse(otherSecret)), false)

const grantCases = [
  [manual, "permissions: { id-token: write }"],
  [manual, "jobs:\n  prepare:\n    permissions: { id-token: write }"],
  ["ci.yml", "jobs:\n  publish:\n    permissions: { id-token: write }"],
  ["package-release.yml", "jobs:\n  draft:\n    permissions: { id-token: write }"],
  ["ci.yml", "permissions: write-all"],
  ["release.yml", "jobs:\n  draft:\n    permissions: write-all"]
]
for (const [name, text] of grantCases) {
  assert.equal(unexpectedOidcGrant(name, parse(text)), true, `${name}\n${text}`)
}
process.stdout.write("publish-packages.yml uses Trusted Publishing from a manually started GitHub-hosted job\n")
