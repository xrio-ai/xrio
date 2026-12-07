// SPDX-License-Identifier: AGPL-3.0-only
// Holds the manual release gate and both registry credentials to the
// hosted job's two publishing steps. No workflow or registry is invoked.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { parse } from "yaml"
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
assert.deepEqual(job.permissions, { attestations: "read", contents: "read" })
assert.equal(job.env, undefined)

const input = "${{ inputs.tag }}"
const npm = "${{ secrets.NPM_TOKEN }}"
const pypi = "${{ secrets.PYPI_TOKEN }}"
const token = "${{ github.token }}"
const [checkRef, checkout, node, prepare, python, publishNpm, publishPyPI] = job.steps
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
assert.deepEqual(publishNpm.env, { NODE_AUTH_TOKEN: npm, TAG: input })
assert.match(publishNpm.run, /^bash infra\/release\/publish-npm\.sh "\$TAG" "\$RUNNER_TEMP\/packages"$/u)
assert.deepEqual(publishPyPI.env, { UV_PUBLISH_TOKEN: pypi, TAG: input })
assert.match(publishPyPI.run, /uv --no-config publish --trusted-publishing never --no-attestations/u)
assert.match(publishPyPI.run, /cd "\$RUNNER_TEMP\/packages"/u)
assert.match(
  publishPyPI.run,
  /--publish-url https:\/\/upload\.pypi\.org\/legacy\/ --check-url https:\/\/pypi\.org\/simple\//u
)
assert.match(publishPyPI.run, /"xrio-\$version-py3-none-any\.whl" "xrio-\$version\.tar\.gz"\n$/u)
assert.deepEqual(source.match(/\bsecrets\b/gu), ["secrets", "secrets"])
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

const exposesRegistrySecret = (name, text) => {
  const definition = parse(text)
  const decoded = stringsOf(definition).join("\n")
  const outsidePublishSteps = (read) => name === manual ? read.replace(npm, "").replace(pypi, "") : read
  return [text, decoded].some((read) =>
    registrySecret.test(outsidePublishSteps(read)) || allSecrets.test(read) || computedSecret.test(read)
  )
    || [definition, ...Object.values(definition?.jobs ?? {})].some(inheritsSecrets)
}

for (const name of readdirSync(directory).filter((file) => /\.ya?ml$/u.test(file))) {
  assert.equal(exposesRegistrySecret(name, readFileSync(new URL(name, directory), "utf8")), false, name)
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
  assert.equal(exposesRegistrySecret(name, text), true, name + "\n" + text)
}
assert.equal(exposesRegistrySecret(other, "env:\n  TOKEN: ${{ secrets [ 'OTHER_TOKEN' ] }}"), false)
process.stdout.write(
  "publish-packages.yml keeps registry tokens in the upload steps of a manually started hosted job\n"
)
