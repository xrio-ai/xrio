// SPDX-License-Identifier: AGPL-3.0-only
// Holds ci.yml's required check to its parts, and its runs to their
// concurrency groups. The check runs as parts side by side, the workflow's jobs but check and dcheck, and the job named check, the
// one the repository's rules require, must succeed only when every part
// succeeded, and fail when any part failed, was cancelled, timed out or was
// skipped: GitHub counts a skipped job as passing a required check, and
// cancels a job that reaches its timeout-minutes, so the job that needs it
// reads its result as cancelled. So:
// 1. check needs every part, runs whatever their ends (always()), under the
//    condition the parts share, and holds one step and no setting that could
//    let its failure through, as continue-on-error, or give its shell a
//    start-up file, as an env;
// 2. that step's script, run here as GitHub runs it, with the parts' results
//    as GitHub gives them, succeeds when every part succeeded and fails when
//    any one failed, was cancelled or was skipped;
// 3. every part runs under that condition alone, so a draft or a fork's pull
//    request gets no run, holds no job-level setting that could let its
//    failure through, nor continue-on-error on any step, and has a literal
//    name that is not a required check's;
// 4. each part and check set a time limit, and the longest part's with
//    check's own is at most 45 minutes;
// 5. a pull request's runs share a group that cancels the run a push
//    supersedes, and each push to main is a group of its own commit, so that
//    no newer run cancels it: a group keeps one pending run and a newer one
//    cancels it, so with one group for main, a commit merged during main's
//    check went unchecked when another merge followed before that check ended.
// Each edit below must fail with the problem it is written to cause.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const path = fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url))
// The condition every part runs under, and check with always(): not for a
// pull request from a fork, whose code must not run on our runners, and not
// for a draft.
const condition = "github.event_name != 'pull_request' || "
  + "(github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft)"
const checkCondition = `always() && (${condition})`
// check's name: "check" only when it runs, as the jobs' comment in ci.yml says.
const checkName = `\${{ (${condition}) && 'check' || 'check (not run)' }}`
// The one expression check's step may read, and what it reads: the parts'
// results, joined by spaces.
const resultsExpression = "${{ join(needs.*.result, ' ') }}"
const requiredChecks = new Set(["check", "dcheck"])
const longestCheckMinutes = 45
// What GitHub gives a job for a part that did not succeed. A part that timed
// out is given cancelled, since GitHub cancels it.
const ends = ["failure", "cancelled", "skipped"]
// The concurrency group: the pull request's ref for its runs, and the commit
// for a push to main. GitHub's && and || give the pull request's ref on a pull
// request, where GitHub's documentation of the events that trigger workflows
// gives it as refs/pull/<number>/merge, never empty, and the commit otherwise.
const concurrencyGroup = "ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}"
// Cancelling a run in progress, for a pull request's runs alone. A push to
// main is alone in its group, so this cancels none of main's runs today; it
// is a second guard, which keeps main's running check if its group is ever
// shared again.
const cancelInProgress = "${{ github.event_name == 'pull_request' }}"

// The keys the workflow, check, its step and each part may hold. A key not
// listed, such as continue-on-error, a step's if, or defaults and env, which
// could give a shell a start-up file that ends it with 0, could let a failure
// through.
const workflowKeys = new Set(["name", "on", "permissions", "concurrency", "jobs"])
const checkKeys = new Set(["name", "needs", "if", "runs-on", "timeout-minutes", "steps"])
const checkStepKeys = new Set(["name", "env", "run"])
const partKeys = new Set(["name", "if", "runs-on", "timeout-minutes", "steps"])
const unlisted = (value, listed) => Object.keys(value ?? {}).filter((key) => !listed.has(key))
const oneLine = (text) => (typeof text === "string" ? text.replace(/\s+/g, " ").trim() : text)
const isMinutes = (value) => Number.isInteger(value) && value > 0

// Runs check's step as GitHub runs a step that names no shell, `bash -e`, with
// RESULTS set as GitHub would for these results, and nothing else in its
// environment but PATH. Returns whether it succeeded.
const succeeds = (script, results) => {
  try {
    execFileSync("bash", ["-e", "-c", script], {
      env: { PATH: process.env["PATH"] ?? "", RESULTS: results.join(" ") },
      stdio: "ignore"
    })
    return true
  } catch {
    return false
  }
}

const problems = (text) => {
  let workflow
  try {
    workflow = parse(text)
  } catch (error) {
    return [`unreadable: ${error instanceof Error ? error.message : String(error)}`]
  }
  const found = []
  for (const key of unlisted(workflow, workflowKeys)) {
    found.push(`workflow setting: it sets ${key}, which the test does not list`)
  }

  // 5. The concurrency group.
  const concurrency = workflow?.concurrency
  if (oneLine(concurrency?.group) !== concurrencyGroup) {
    found.push(`concurrency: the group is ${JSON.stringify(concurrency?.group)}, not ${concurrencyGroup}`)
  }
  if (oneLine(concurrency?.["cancel-in-progress"]) !== cancelInProgress) {
    found.push(
      `concurrency: cancel-in-progress is ${JSON.stringify(concurrency?.["cancel-in-progress"])}, `
        + `not ${cancelInProgress}`
    )
  }

  const jobs = workflow?.jobs ?? {}
  const check = jobs.check
  if (check === undefined) return [...found, "check: the workflow has no job check"]
  const parts = Object.keys(jobs).filter((id) => !requiredChecks.has(id))
  if (parts.length === 0) found.push("parts: the workflow has no job but check and dcheck")

  // 1. check itself.
  for (const key of unlisted(check, checkKeys)) {
    found.push(`check setting: check sets ${key}, which the test does not list`)
  }
  if (oneLine(check.name) !== checkName) {
    found.push(`check name: check is named ${JSON.stringify(check.name)}, not "check" only when it runs`)
  }
  const needs = Array.isArray(check.needs) ? check.needs : [check.needs]
  const missing = parts.filter((id) => !needs.includes(id))
  if (missing.length > 0 || needs.length !== parts.length) {
    found.push(`needs: check needs ${JSON.stringify(check.needs)}, not every part, ${JSON.stringify(parts)}`)
  }
  if (oneLine(check.if) !== checkCondition) {
    found.push(`check condition: check runs if ${JSON.stringify(check.if)}, not always() under the parts' condition`)
  }
  const steps = Array.isArray(check.steps) ? check.steps : []
  if (steps.length !== 1) found.push(`check steps: check has ${steps.length}, not one`)
  const step = steps[0]
  for (const key of unlisted(step, checkStepKeys)) {
    found.push(`check step setting: check's step sets ${key}, which the test does not list`)
  }
  if (JSON.stringify(step?.env) !== JSON.stringify({ RESULTS: resultsExpression })) {
    found.push(`check step environment: it is ${JSON.stringify(step?.env)}, not RESULTS: ${resultsExpression} alone`)
  }

  // 2. check's script, for each end of each part.
  const script = typeof step?.run === "string" ? step.run : ""
  if (script.includes("${{")) found.push("expression in check's script: it reads one the test does not run")
  const success = parts.map(() => "success")
  if (!succeeds(script, success)) found.push("simulation: check fails when every part succeeded")
  if (succeeds(script, [])) found.push("simulation: check succeeds with no part's result")
  for (const end of ends) {
    for (const [index, id] of parts.entries()) {
      const results = success.map((result, at) => (at === index ? end : result))
      if (succeeds(script, results)) found.push(`simulation ${end}: check succeeds when ${id} ended ${end}`)
    }
  }

  // 3. and 4. The parts, and the time limits.
  for (const id of parts) {
    const part = jobs[id]
    for (const key of unlisted(part, partKeys)) {
      found.push(`part setting: ${id} sets ${key}, which the test does not list`)
    }
    if (oneLine(part?.if) !== condition) {
      found.push(`part condition: ${id} runs if ${JSON.stringify(part?.if)}, not under the parts' condition`)
    }
    const name = part?.name
    if (typeof name !== "string" || name.includes("${{") || requiredChecks.has(name.trim())) {
      found.push(`part name: ${id} is named ${JSON.stringify(name)}, not a literal name apart from the required checks`)
    }
    for (const [index, partStep] of (Array.isArray(part?.steps) ? part.steps : []).entries()) {
      if (partStep?.["continue-on-error"] !== undefined) {
        found.push(`part step setting: ${id}, step ${index + 1}, sets continue-on-error`)
      }
    }
    if (!isMinutes(part?.["timeout-minutes"])) {
      found.push(`time limit: ${id} has ${JSON.stringify(part?.["timeout-minutes"])}, not a whole number of minutes`)
    }
  }
  if (!isMinutes(check["timeout-minutes"])) {
    found.push(`time limit: check has ${JSON.stringify(check["timeout-minutes"])}, not a whole number of minutes`)
  }
  const longestPart = Math.max(0, ...parts.map((id) => jobs[id]?.["timeout-minutes"]).filter(isMinutes))
  if (longestPart + (check["timeout-minutes"] ?? 0) > longestCheckMinutes) {
    found.push(
      `time limit: the longest part's ${longestPart} minutes and check's ${check["timeout-minutes"]} `
        + `come to more than ${longestCheckMinutes}`
    )
  }
  return found
}

const checkJob = "  check:\n"
const checkStep = "      - name: Require every part of the check to have succeeded\n"
const loop = "[[ $result == success ]] || exit 1"
const partCondition = "    if: >-\n      github.event_name != 'pull_request' ||\n"
// Each edit replaces the first occurrence of `from` with `to`, and must fail
// with `problem`.
const edits = [
  {
    name: "a failed part let through",
    from: loop,
    to: "[[ $result == success || $result == failure ]] || exit 1",
    problem: "simulation failure"
  },
  {
    name: "a cancelled or timed-out part let through",
    from: loop,
    to: "[[ $result == success || $result == cancelled ]] || exit 1",
    problem: "simulation cancelled"
  },
  {
    name: "a skipped part let through",
    from: loop,
    to: "[[ $result != failure && $result != cancelled ]] || exit 1",
    problem: "simulation skipped"
  },
  {
    name: "check skipped, not failed, when a part did not succeed",
    from: "      always() && (github.event_name",
    to: "      (github.event_name",
    problem: "check condition"
  },
  {
    name: "a part left out of check",
    from: "    needs: [static, ",
    to: "    needs: [",
    problem: "needs"
  },
  {
    name: "check's failure let through",
    from: checkJob,
    to: `${checkJob}    continue-on-error: true\n`,
    problem: "check setting"
  },
  {
    name: "check's step skipped by a condition",
    from: checkStep,
    to: `${checkStep}        if: false\n`,
    problem: "check step setting"
  },
  {
    name: "a start-up file for check's shell",
    from: "          RESULTS: ",
    to: "          BASH_ENV: /tmp/t\n          RESULTS: ",
    problem: "check step environment"
  },
  {
    name: "the results named in the script",
    from: "          for result in $RESULTS; do\n",
    to: "          for result in ${{ join(needs.*.result, ' ') }}; do\n",
    problem: "expression in check's script"
  },
  {
    name: "a start-up file for every job's shell",
    from: "permissions:\n",
    to: "env:\n  BASH_ENV: /tmp/t\npermissions:\n",
    problem: "workflow setting"
  },
  {
    name: "a part that runs for a draft",
    from: " && !github.event.pull_request.draft)\n    runs-on:",
    to: ")\n    runs-on:",
    problem: "part condition"
  },
  {
    name: "a part whose failure is let through",
    from: partCondition,
    to: `    continue-on-error: true\n${partCondition}`,
    problem: "part setting"
  },
  {
    name: "a step of a part whose failure is let through",
    from: "      - run: pnpm check\n",
    to: "      - run: pnpm check\n        continue-on-error: true\n",
    problem: "part step setting"
  },
  {
    name: "a part named as the required check",
    from: "    name: static checks and the tools' tests\n",
    to: "    name: check\n",
    problem: "part name"
  },
  {
    name: "a part with no time limit",
    from: "    timeout-minutes: 30\n",
    to: "",
    problem: "time limit"
  },
  {
    name: "a part longer than a check may take",
    from: "    timeout-minutes: 30\n",
    to: "    timeout-minutes: 45\n",
    problem: "time limit"
  },
  {
    name: "check's own limit past what a check may take",
    from: "    timeout-minutes: 5\n",
    to: "    timeout-minutes: 20\n",
    problem: "time limit"
  },
  {
    name: "every push to main in one group",
    from: "  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}\n",
    to: "  group: ci-${{ github.ref }}\n",
    problem: "concurrency"
  },
  {
    name: "a pull request's runs in a group per commit",
    from: "  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}\n",
    to: "  group: ci-${{ github.sha }}\n",
    problem: "concurrency"
  },
  {
    name: "cancel-in-progress set for main's runs too",
    from: "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
    to: "  cancel-in-progress: true\n",
    problem: "concurrency"
  }
]

const source = readFileSync(path, "utf8")
const failures = problems(source)
for (const { name, from, to, problem } of edits) {
  if (!source.includes(from)) {
    failures.push(`the edit "${name}" no longer applies to ci.yml; update it`)
    continue
  }
  const found = problems(source.replace(from, to))
  if (!found.some((each) => each.startsWith(`${problem}:`))) {
    failures.push(`the edit "${name}" does not fail with "${problem}": ${JSON.stringify(found)}`)
  }
}
if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  "check needs every part and succeeds only when each succeeded, failing when one failed, was cancelled or "
    + `was skipped; the parts run under its condition, their running time within ${longestCheckMinutes} minutes with it; `
    + "each push to main is a concurrency group of its own commit; "
    + `and each of the ${edits.length} edits fails with the problem it causes\n`
)
