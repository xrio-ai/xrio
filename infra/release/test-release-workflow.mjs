// SPDX-License-Identifier: AGPL-3.0-only
// Holds release.yml to the rules its header gives:
// 1. it starts on a push of a tag of the two forms alone, browser-<version>
//    and browser-<version>-<n>, so that no pull request, a fork's among
//    them, no other event and no other tag starts the self-hosted job: its
//    patterns, read as GitHub reads them, take every tag of those forms
//    below and none of the others;
// 2. the workflow gives no permission, and each job names its own: files,
//    list, sign, macos, windows and windows-verify read contents alone; draft writes
//    contents alone, to make the draft and upload to it; attest holds
//    id-token and attestations alone, and no other job holds either;
//    upload-list writes contents alone; remove-artifacts and
//    windows-approval write actions and read contents alone, the second to
//    check out remove-artifacts.sh, and no other job holds actions;
// 3. attest runs only when the repository is public, after draft, once draft
//    has passed, whether macos ran or was skipped, and runs
//    nothing of the repository's: no checkout, and no step but the one that
//    writes SHA256SUMS from draft's output and the attesting action; while
//    the repository is private, draft says why no attestation is made;
// 4. every action is pinned by its commit;
// 5. three steps alone are given secrets: sign's step that signs the list,
//    given the release's signing key as RELEASE_LIST_SIGNING_KEY in its env,
//    which runs sign-list.mjs alone and first signs the list of the first
//    release made once the repository is public, while that release is
//    still a draft; macos's step that signs the app with the Developer ID,
//    given the five secrets of the certificate and the notary key, each in
//    its env by its own name, which runs sign-mac.sh developer-id alone;
//    each of these two only while the repository is public, so that neither
//    the release's key nor the Developer ID signs anything, and nothing is
//    sent to Apple, while it is private; and windows's step that signs the
//    signing account in, given its two secrets, WINDOWS_SIGNING_LOGIN and
//    WINDOWS_SIGNING_OTP_SECRET, each in its env by its own name, which runs
//    sign-in.ps1 alone, with no condition of its own: the environment's tag
//    rule and its reviewer's approval are what release its secrets, and
//    rule 20 keeps the job from reaching it unless the repository is
//    public, where alone GitHub asks that approval. No
//    other step, job or the workflow names a secret; and of the steps that
//    name the job's token, the seven that call GitHub's API alone do, as
//    GITHUB_TOKEN in their env, never in a command's text or the workflow's
//    or a job's env. The actions get it through their own inputs, which
//    default to it: no test of this file can see that, and
//    actions/checkout's persist-credentials: false keeps it out of Git's
//    settings;
// 6. files checks that public tags are on main before gathering.
//    A private rehearsal may use a scratch branch.
//    files and list each gather the files by one step that runs
//    gather-release.sh alone, which checks the tag and runs
//    release-files.sh; files gives that step's output sums as its own, and
//    draft gives as its output sums the SHA256SUMS it uploads, by a step
//    that runs whatever the release holds, after it has checked the files
//    list handed on and before the upload; no step runs release-files.sh
//    itself; list writes the list with write-release-list.ts, as the list's
//    unsigned text among the files it gathered, the location database's
//    credit among them, once the signed macOS and Windows archives are in
//    place, and
//    draft uploads every file list handed on, by a step that gives the
//    upload the run's commit and the release the list was written on, as
//    list's output earlier;
// 7. one release run at a time, whatever its tag, and none in progress
//    cancelled. GitHub keeps one run waiting in a group: a newer one replaces
//    it, which then made no draft, so its tag is pushed again;
// 8. sign runs after draft, once draft has passed, whether macos ran or was
//    skipped, on a runner GitHub hosts, uses no action but
//    checkout, of sign-list.mjs alone, and the two that move artifacts, and
//    signs only once the list's text checks against the SHA-256 draft gave:
//    with the release's key while the repository is public, and otherwise
//    with a throwaway key, by one step each, so that a run signs once; and no
//    job or step of the workflow goes on past its own failure
//    (continue-on-error), so that a failed check stops the run;
// 9. the list's text goes from draft to sign as the artifact
//    release-list-text, with its SHA-256 as draft's output list, and the
//    signed list from sign to upload-list as release-list-signed; upload-list
//    runs after both, once both have passed, whether macos ran or was
//    skipped, on a runner GitHub hosts and gives the signed list
//    through upload-signed-list.sh, with that SHA-256, to the draft the job
//    draft made, named by the id upload-draft.sh printed, draft's output
//    draft;
// 10. no other workflow of the repository names one of the eight secrets or
//    the environment windows-signing, passes every secret to a workflow it
//    calls (secrets: inherit), or reads every secret at once
//    (toJSON(secrets)), each in any letter case, in its text or as YAML
//    reads it, quotes and escapes undone, so that release.yml's three steps
//    stay the only places a run reaches them. It guards against a slip:
//    anyone who can write a workflow can still name a secret, as by an
//    expression that builds its name;
// 11. macos, named as check-draft.sh reads it, which lets that job alone be
//    skipped, runs after files, only when files names a macOS archive, on a
//    macOS runner GitHub hosts, uses no action but checkout, of sign-mac.sh,
//    sign-mac-app.py and the three files it reads alone, setup-python for the Python
//    Chromium's signing scripts need, and the two that move artifacts, and
//    runs, in this order, the check of the archive against
//    the SHA-256 files gave and its unpacking, one signing step for each
//    condition, the Developer ID's while the repository is public and the
//    ad-hoc one otherwise, so that a run signs once, and the step that gives
//    the signed app on; and it keeps Apple's answer and log whatever the
//    answer, the run's cancel among what can end it, while the repository
//    is public;
// 12. the macOS archive goes from files to macos as the artifact
//    macos-unsigned, with its name and SHA-256 as files' outputs macos and
//    macos-sha256, and the signed app from macos to list as macos-signed,
//    with its SHA-256 as macos's output sha256; list runs after files,
//    macos and windows, once files has passed and each of the other two has
//    passed or been skipped, gathers the
//    files again and refuses archives other than those files gathered, by
//    their SHA256SUMS, takes the signed app only when files names a macOS
//    archive, checks it against macos's SHA-256, and puts a macOS archive in
//    place only from it, by place-signed.sh, given the gathered files, the
//    name files gave and the checked app.
// 13. remove-artifacts runs on a runner GitHub hosts, after files, macos,
//    windows, list, draft and windows-verify, whatever they did, checks out
//    remove-artifacts.sh alone and runs it, by one step and no other
//    action. The script deletes the run's five artifacts that hold the
//    release's archives or their files, the two macOS ones, the two Windows
//    ones and release-files, then lists each name again until none is
//    listed, deleting again each id still listed before the next listing,
//    so that the last listing gives the verdict: run here against a
//    stand-in for gh, it deletes all five; when listing or deleting one
//    fails every time, still deletes the others, and ends in failure; when
//    a deletion or a listing fails once, deletes it on the read-back and
//    passes; passes when a deleted artifact is still listed for a while;
//    and fails when one is listed after every read, with no deletion after
//    the last;
// 14. the job that can write the repository's contents takes the release
//    from the job that installs as data alone: list, on our own runner,
//    reads contents alone and hands draft every file draft uploads, with
//    the release's notes, as the artifact release-files, with a manifest of
//    their SHA-256s whose own SHA-256 is its output manifest; draft runs on
//    a runner GitHub hosts after list, once list has passed, uses no action
//    but checkout, of upload-draft.sh and github-api.sh alone, and the two
//    that move artifacts, and checks what it took before anything else
//    reads it; and, when the artifact cannot be taken, as when only the
//    failed jobs are run again after remove-artifacts deleted it, says to
//    run the release again whole, and every job uploads each artifact with
//    overwrite, so that running it again whole replaces one an earlier
//    attempt left. Run here, list's step writes a manifest
//    that names each file it hands on, and draft's step passes what list
//    made and refuses a changed file, a file the manifest does not name, a
//    file it names that is missing, and a SHA-256 of another manifest, or
//    none; and refuses a manifest that names a path outside the artifact
//    before sha256sum reads any path the manifest names.
// 15. windows, named as check-draft.sh reads it, which lets that job alone be
//    skipped with macos, runs after files, only when files names a Windows
//    archive, on a Windows runner GitHub hosts, in the environment
//    windows-signing, named by its literal name, as no other job of the
//    workflow names one; in Windows PowerShell with no profile and never
//    waiting for input; uses no action but checkout, of
//    infra/release/windows/ alone, and the two that move artifacts; and
//    runs, in this order and nothing else: rule 20's check-public.ps1, the
//    check of the files' manifest, install-client.ps1, check-public.ps1
//    again, sign-in.ps1, sign-files.ps1, show-windows.ps1 on a
//    failure alone, sign-out.ps1 whatever happened before it, and the step
//    that gives the signed files on; each step, the actions' among them,
//    has a time limit, so that one that waits on a window fails on its own
//    and the sign-out still runs; install-client.ps1's has 15 minutes, for a
//    download tried up to four times; and every step's limits together, with
//    5 minutes more for the runner's own steps, fit in the job's limit, so
//    that the sign-out runs inside it however long each step before it took;
// 16. two walls keep the signing to release tags, each tested for what it
//    alone refuses. The first is the workflow's own tag patterns, rule 1,
//    which decide which tags start signing: a browser version of four
//    dotted numbers, and an optional -<n>. The second is the environment
//    windows-signing's one tag rule, as GitHub matches it, written below as
//    it was set on 2026-12-21. GitHub's syntax cannot say "digits and
//    nothing more": it is a wildcard filter, whose * takes any characters
//    but /, so it takes some tags the workflow does not start on, which the
//    test lists, and those are refused by the first wall alone, which alone
//    checks a version's form. What the rule alone refuses is a tag that does
//    not start with browser- and a digit, or lacks three more dots each with
//    a digit after it, as a signing trial's tag or a branch's name. Every
//    tag the workflow starts
//    on is one the rule takes, read over rule 1's sample tags, so that a
//    pattern added to the workflow that the rule does not take fails here.
//    The rule itself is GitHub's setting, not the repository's: docs say
//    who checks it against this test;
// 17. the Windows files go from files to windows as the artifact
//    windows-unsigned: files takes them from the one Windows archive the
//    release holds with take-windows-files.py, given signed-files.txt, and
//    gives the archive's name and the SHA-256 of the files' manifest as its
//    outputs windows and windows-manifest, uploading the artifact only then;
//    windows takes the artifact, checks the manifest against that SHA-256
//    before anything else runs but its checkout and rule 20's check, signs
//    the files it took, by that manifest,
//    and gives them to list as the artifact windows-signed, a tar file with
//    its SHA-256 as windows's output sha256; and list takes windows-signed
//    only when files names a Windows archive, checks it against windows's
//    SHA-256, and puts a Windows archive in place only from it, by
//    place-signed.sh, given the gathered files, the name files gave and the
//    checked files, and nothing else: no certificate, so that their signer
//    is held to the release's certificate.txt, which place-signed.sh alone
//    names. Run here, files' step takes nothing
//    and gives nothing from a release without a Windows archive, takes the
//    listed files of one and gives its name and its manifest's SHA-256, and
//    fails, giving nothing, for two Windows archives or for one whose PE
//    files are not the list;
// 18. windows-approval bounds the wait for windows' approval: it runs after
//    files, only when files names a Windows archive, on a runner GitHub
//    hosts, with no action but checkout, of remove-artifacts.sh alone, and
//    one step, given the token as GITHUB_TOKEN, whose window, in minutes, is
//    its first line, window=<minutes>. Run here against a stand-in for gh
//    that answers this run's calls alone, and a stand-in clock that the
//    reads and sleeps move on: it ends at once without deleting or
//    cancelling when windows has started or ended, after the reads it took
//    when windows was waiting and then started; and when windows has not
//    started by the window's end, or its state cannot be read, it deletes
//    the five artifacts by remove-artifacts.sh, then asks for the run's
//    cancel, asked again every 30 seconds while GitHub refuses it, ten times
//    in all, and fails. The window is a deadline on the clock, from when
//    files ended, which each read of the run's jobs gives with windows'
//    state, so that a runner that starts this job five minutes late does not
//    move its end, nor a first read refused; until a read gives that time,
//    as a time no later than the job's start, it runs from the job's start,
//    and the log says so. Whatever the reads take, its
//    first deletion comes no sooner than the window's end
//    and no later than a minute's sleep and a read of 20 seconds after it,
//    since each read is cut at 20 seconds; and it ends within the job's time
//    limit when every read hangs and every cancel is refused, and all five
//    are deleted then too, a deletion GitHub refuses once among them, so
//    that the files stop being downloadable at the
//    window's end whether or not GitHub takes the cancel; a cancel never
//    taken is said in the run's errors, with what a person does: cancel the
//    run by hand, and delete each of the five still listed. A windows approved
//    after that deletion, or approved but still queued at the read at the
//    window's end, finds no files: it downloads windows-unsigned by
//    its name, which fails when the artifact is gone, before every other
//    step but its checkout and rule 20's check, which passes only while the
//    repository is public, with no condition and no other input but its
//    path, and each step that signs or gives files on runs only when every
//    step before it passed, so it signs nothing. remove-artifacts runs
//    whatever the run's end, a cancel's among them, by its always(), rule
//    13.
// 19. windows-verify, named as check-draft.sh reads it, which lets that job
//    be skipped with windows, runs after files, draft and sign, only when
//    files names a Windows archive and draft and sign passed, on a Windows
//    runner GitHub hosts, under a time limit, and runs these steps alone, in
//    this order, each but the last two only once every step before it
//    passed: line endings kept as committed; the checkout, which keeps the
//    token out of Git's settings; the listener watch's start; release-files
//    and release-list-signed taken, by their names; verify-archive.ps1 on
//    the archive files names, in Windows PowerShell, against the SHA256SUMS
//    draft gave as its output sums; Node and pnpm installed by
//    install-windows-tools.sh; the workspace installed by its lockfile with
//    no package's install scripts; while the repository is public alone,
//    install-draft.ts on that archive and the signed list, right after the
//    watch's check; while it is private alone, a notice that the build was
//    not installed; and the watch's stop, whatever happened before it. No
//    step that installs anything or runs Node comes before verify-archive.ps1,
//    so that no code installed can make a refused archive pass; each step
//    that runs something has a time limit;
// 20. windows signs only while the repository is public, since GitHub holds
//    an environment's required reviewers, on the organization's plan, only
//    in a public repository, and windows-signing's reviewer is what keeps a
//    signing to a run Abed approved: windows's first step after its
//    checkout, and before every other, and again the step right before the
//    sign-in, run check-public.ps1, with no condition, given the event's
//    visibility as EVENT_VISIBILITY and the token as GITHUB_TOKEN and
//    nothing else, and nothing that lets the job go on past either, so that,
//    unless the repository is public both in the run's event, which "Re-run
//    all jobs" keeps as it was, and as GitHub's API gives it at each, the
//    steps after it
//    run only to show the desktop's texts and sign out, and list, which
//    needs windows passed, makes no draft. test-check-public.ps1, run by
//    windows-signing-test.yml, holds what the script refuses;
// Rules 1 to 9 and 11 to 20 each fail here when an edit below breaks them,
// and rule 10 when a slip below is written into a workflow.
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { stringsOf } from "./fixtures/workflow-values.mjs"

const path = fileURLToPath(new URL("../../.github/workflows/release.yml", import.meta.url))
const source = readFileSync(path, "utf8")
const isPublic = "github.event.repository.visibility == 'public'"
const isPrivate = "github.event.repository.visibility != 'public'"
const ancestryDepth = `\${{ ${isPublic} && '0' || '1' }}`
const ancestryStepName = "Check the tag is on main"
// What sign runs: the check of the list's text, and its two ways to sign.
const checkRun = [
  "[[ $SHA256 =~ ^[0-9a-f]{64}$ ]] || {",
  "  echo \"::error::The draft job gave no SHA-256 of the list's text.\"",
  "  exit 1",
  "}",
  "echo \"$SHA256  $RUNNER_TEMP/text/release-list.unsigned.json\" | sha256sum --check --strict"
].join("\n")
const signRun =
  "node infra/release/sign-list.mjs \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\""
const throwawayRun =
  "node infra/release/sign-list.mjs --throwaway \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\""
// The five secrets of the Developer ID certificate and the notary key, and
// what macos runs with them, and without them in a rehearsal.
const macosSecrets = [
  "MACOS_CERTIFICATE_P12",
  "MACOS_CERTIFICATE_PASSWORD",
  "NOTARY_API_KEY",
  "NOTARY_API_KEY_ID",
  "NOTARY_API_ISSUER_ID"
]
const developerIdRun = "bash infra/release/sign-mac.sh developer-id \"$RUNNER_TEMP/unsigned\" \"$RUNNER_TEMP/signed\""
const adHocRun = "bash infra/release/sign-mac.sh ad-hoc \"$RUNNER_TEMP/unsigned\" \"$RUNNER_TEMP/signed\""
const hasMacos = "needs.files.outputs.macos != ''"
// The two secrets of the Windows signing account, and what windows runs.
const windowsSecrets = ["WINDOWS_SIGNING_LOGIN", "WINDOWS_SIGNING_OTP_SECRET"]
const hasWindows = "needs.files.outputs.windows != ''"
const windowsShell = "powershell -NoLogo -NoProfile -NonInteractive -Command \". '{0}'\""
// What windows's first step after its checkout runs: the refusal unless the
// repository is public, in the event and now.
const windowsGateRun = "infra/release/windows/check-public.ps1"
const windowsGateEnv = {
  EVENT_VISIBILITY: "${{ github.event.repository.visibility }}",
  GITHUB_TOKEN: "${{ github.token }}"
}
// That step as the workflow writes it, and the sign-in's, which it must come before.
const windowsGateStep = "      - name: Refuse to sign unless the repository is public\n        timeout-minutes: 1\n"
  + "        env:\n          EVENT_VISIBILITY: ${{ github.event.repository.visibility }}\n"
  + "          GITHUB_TOKEN: ${{ github.token }}\n"
  + `        run: ${windowsGateRun}\n`
const windowsGateAgainComment = "      # Again right before the sign-in, since the steps before it can take\n"
  + "      # minutes, in which the repository's visibility can change.\n"
const windowsGateAgainStep =
  "      - name: Refuse to sign unless the repository is still public\n        timeout-minutes: 1\n"
  + "        env:\n          EVENT_VISIBILITY: ${{ github.event.repository.visibility }}\n"
  + "          GITHUB_TOKEN: ${{ github.token }}\n"
  + `        run: ${windowsGateRun}\n`
// Whether <step> is the check that the repository is public, as rule 20 holds it.
const isGate = (step) =>
  (step?.run ?? "").trim() === windowsGateRun
  && JSON.stringify(Object.keys(step).toSorted()) === JSON.stringify(["env", "name", "run", "timeout-minutes"])
  && JSON.stringify(step.env) === JSON.stringify(windowsGateEnv)
const windowsSignInStep = "      - name: Sign the account in\n        timeout-minutes: 3\n        env:\n"
  + "          WINDOWS_SIGNING_LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"
  + "          WINDOWS_SIGNING_OTP_SECRET: ${{ secrets.WINDOWS_SIGNING_OTP_SECRET }}\n"
  + "        run: infra/release/windows/sign-in.ps1\n"
const windowsRuns = [
  { name: "check-public.ps1", is: windowsGateRun },
  {
    name: "the manifest's check",
    starts: "$ErrorActionPreference = 'Stop'\nif ($env:SHA256 -cnotmatch '^[0-9a-f]{64}$')"
  },
  { name: "install-client.ps1", is: "infra/release/windows/install-client.ps1 \"$env:RUNNER_TEMP\\client\"" },
  { name: "check-public.ps1 again", is: windowsGateRun },
  { name: "sign-in.ps1", is: "infra/release/windows/sign-in.ps1" },
  {
    name: "sign-files.ps1",
    is: "infra/release/windows/sign-files.ps1 -Folder \"$env:RUNNER_TEMP\\unsigned\\files\" "
      + "-Manifest \"$env:RUNNER_TEMP\\unsigned\\manifest.txt\""
  },
  { name: "show-windows.ps1", is: "infra/release/windows/show-windows.ps1", if: "failure()" },
  { name: "sign-out.ps1", is: "infra/release/windows/sign-out.ps1", if: "always()" },
  { name: "the hand-off", starts: "$ErrorActionPreference = 'Stop'\n& \"$env:SystemRoot\\System32\\tar.exe\" -cf" }
]
// The conditions of the jobs after draft, which run past a skipped macos.
const afterDraft = "!cancelled() && needs.draft.result == 'success'"
const verifyCondition = `\${{ !cancelled() && ${hasWindows} && needs.draft.result == 'success' `
  + "&& needs.sign.result == 'success' }}"
const watchCheck =
  "pwsh -NoProfile -NonInteractive -File infra/ci-runner/watch-listeners.ps1 check \"$RUNNER_TEMP\\\\listeners\""
const verifyRun =
  "infra/release/windows/verify-archive.ps1 -Archive \"$env:RUNNER_TEMP\\handed\\release\\$env:WINDOWS\" "
  + "-Sums \"$env:RUNNER_TEMP\\SHA256SUMS\" -Folder \"$env:RUNNER_TEMP\\unpacked\""
const installDraftRun =
  "node apps/xrio/scripts/install-draft.ts --platform \"$platform\" --folder \"$USERPROFILE\\\\xrio-draft\" \\\n"
  + "  \"$RUNNER_TEMP\\\\signed\\\\release-list.json\" \"$RUNNER_TEMP\\\\handed\\\\release\\\\$WINDOWS\""
const windowsName = "${{ needs.files.outputs.windows }}"
// Each step of windows-verify, in order, as what it must be: its action and
// inputs, or what it runs, with its shell, env and condition.
const verifySteps = [
  { name: "the line endings kept", run: (run) => run === "git config --global core.autocrlf false" },
  { name: "the checkout", uses: "actions/checkout", with: { "persist-credentials": false } },
  {
    name: "the watch's start",
    shell: "pwsh",
    run: (run) => run === "infra/ci-runner/watch-listeners.ps1 start \"$env:RUNNER_TEMP\\listeners\""
  },
  {
    name: "release-files taken",
    uses: "actions/download-artifact",
    with: { name: "release-files", path: "${{ runner.temp }}/handed" }
  },
  {
    name: "release-list-signed taken",
    uses: "actions/download-artifact",
    with: { name: "release-list-signed", path: "${{ runner.temp }}/signed" }
  },
  {
    name: "verify-archive.ps1",
    shell: windowsShell,
    env: { SUMS: "${{ needs.draft.outputs.sums }}", WINDOWS: windowsName },
    run: (run) =>
      run.startsWith("$ErrorActionPreference = 'Stop'\n")
      && run.includes("[System.IO.File]::WriteAllText(\"$env:RUNNER_TEMP\\SHA256SUMS\", $env:SUMS)\n")
      && run.endsWith(`\n${verifyRun}`),
    verifies: true
  },
  { name: "Node and pnpm", run: (run) => run === "bash infra/ci-runner/install-windows-tools.sh node" },
  { name: "the workspace", run: (run) => run === "pnpm install --frozen-lockfile --ignore-scripts" },
  {
    name: "install-draft.ts, after the watch's check, while public",
    if: isPublic,
    env: { WINDOWS: windowsName },
    run: (run) => run.endsWith(`\n${watchCheck}\n${installDraftRun}`)
  },
  {
    name: "the notice, while private",
    if: isPrivate,
    run: (run) => run.startsWith("echo \"::notice::The draft's Windows build was not installed.")
  },
  {
    name: "the watch's stop, whatever happened",
    if: "always()",
    shell: "pwsh",
    run: (run) => run === "infra/ci-runner/watch-listeners.ps1 stop \"$env:RUNNER_TEMP\\listeners\""
  }
]
// Whether <step> is <held>, as verifySteps gives it.
const stepIs = (step, held) => {
  const uses = held.uses === undefined
    ? step.uses === undefined
    : step.uses?.split("@")[0] === held.uses && JSON.stringify(step.with) === JSON.stringify(held.with)
  const run = held.run === undefined
    ? step.run === undefined
    : typeof step.run === "string" && held.run(step.run.trim())
  return uses && run && step.if === held.if && step.shell === held.shell
    && JSON.stringify(step.env) === JSON.stringify(held.env)
}
// Whether <step> installs anything or runs Node: what must come after the
// archive's checks.
const installs = (step) =>
  step.uses?.startsWith("actions/setup-")
  || /\b(install-windows-tools|pnpm|npm|npx|node|corepack|pip|uv|winget|choco)\b/u.test(step.run ?? "")
const attestCondition = `\${{ ${afterDraft} && ${isPublic} }}`
const signCondition = `\${{ ${afterDraft} }}`
const uploadListCondition = `\${{ ${afterDraft} && needs.sign.result == 'success' }}`
const listCondition = "${{ !cancelled() && needs.files.result == 'success' && "
  + "(needs.macos.result == 'success' || needs.macos.result == 'skipped') && "
  + "(needs.windows.result == 'success' || needs.windows.result == 'skipped') }}"
const draftCondition = "${{ !cancelled() && needs.list.result == 'success' }}"

// A tag filter pattern as GitHub reads one, matched against the whole tag,
// for the part of its syntax the workflow uses: a class in brackets, + for
// one or more of what goes before, and literal characters. Any other
// special character throws, so that a pattern this cannot read fails.
const tagPattern = (pattern) => {
  let expression = ""
  for (let i = 0; i < pattern.length; i++) {
    const character = pattern[i]
    if (character === "[") {
      const end = pattern.indexOf("]", i)
      if (end === -1) throw new Error(`an unclosed class in ${pattern}`)
      expression += pattern.slice(i, end + 1)
      i = end
    } else if (character === "+") {
      expression += "+"
    } else if ("*?!".includes(character)) {
      throw new Error(`${pattern} holds ${character}, which this test does not read`)
    } else {
      expression += character.replace(/[.\\^$|(){}]/u, "\\$&")
    }
  }
  return new RegExp(`^${expression}$`, "u")
}
const tagsTaken = ["browser-150.0.7800.12", "browser-1.2.3.4-2", "browser-150.0.7800.12-10", "browser-159.0.8154.112"]
const retiredBrowserTag = "browser-150.0.7800.12-next.20261208"
const retiredBrowserPattern = "browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-next." + "[0-9]".repeat(8)
const tagsLeft = [
  retiredBrowserTag,
  "browser-150.0.7800.12-typo",
  "browser-150.0.7800",
  "browser-150.0.7800.12.1",
  "browser-150a0.7800.12",
  "browser-",
  "browser-x",
  "v150.0.7800.12",
  "browser-150.0.7800.12-",
  "browser-signing-trial-1",
  "release-150.0.7800.12"
]

// The environment windows-signing's one tag rule, as set on GitHub on
// 2026-12-21, and tags it must not take: the signing trials', and others
// without browser- and a digit, then three more dots each with a digit
// after it.
const environmentRule = "browser-[0-9]*.[0-9]*.[0-9]*.[0-9]*"
// Tags the rule takes, since its * takes any characters but /, which the
// workflow's patterns refuse: the first wall alone keeps them from signing.
const environmentTakesWorkflowLeaves = [
  "browser-150.0.7800.12-next.20261208",
  "browser-150.0.7800.12.1",
  "browser-150.0.7800.12-typo",
  "browser-159.0.8154.112-",
  "browser-150a0.7800.12.3",
  "browser-159.next.0.8154.112"
]
const environmentLeaves = [
  "browser-signing-trial-1",
  "browser-signing-trial-12",
  "browser-",
  "browser-x",
  "browser-150.0.7800",
  "browser-150a0.7800.12",
  "v150.0.7800.12",
  "release-150.0.7800.12",
  "browser-150.0.7800.12/x"
]
// A rule as GitHub matches a deployment's tag against one, fnmatch's way:
// * as any run of characters but /, ? as one, a class in brackets, and
// every other character as itself, against the whole tag.
const environmentPattern = (rule) => {
  let expression = ""
  for (let i = 0; i < rule.length; i++) {
    const character = rule[i]
    if (character === "[") {
      const end = rule.indexOf("]", i)
      if (end === -1) throw new Error(`an unclosed class in ${rule}`)
      expression += rule.slice(i, end + 1)
      i = end
    } else if (character === "*") {
      expression += "[^/]*"
    } else if (character === "?") {
      expression += "[^/]"
    } else {
      expression += character.replace(/[.\\^$|(){}+]/u, "\\$&")
    }
  }
  return new RegExp(`^${expression}$`, "u")
}

// An env that gives each secret of <names> by its own name.
const secretsEnv = (names) => Object.fromEntries(names.map((name) => [name, `\${{ secrets.${name} }}`]))
// How many times <read> names the secrets context, in any letter case.
const secretsNamed = (read) => (read.match(/\bsecrets\b/giu) ?? []).length
// Our own runner, which mounts the folders builds are packed into.
const ourRunner = ["self-hosted", "linux", "x64", "xrio-bench"]
// The name of draft's step that checks what list handed on.
const handOffCheckName = "Check the release's files against the manifest list gave"
// Whether <job> runs on a runner GitHub hosts, used for one job and discarded:
// a Linux one, or with <system> macos, a macOS one.
const hosted = (job, system = "ubuntu") =>
  typeof job?.["runs-on"] === "string" && new RegExp(`^${system}-[0-9.]+$`, "u").test(job["runs-on"])
// The steps of <job> that <action>, upload or download, the run's artifact <name>.
const artifact = (job, action, name) =>
  (job.steps ?? []).filter((step) => step.uses?.startsWith(`actions/${action}-artifact@`) && step.with?.name === name)

// remove-artifacts.sh, which remove-artifacts and windows-approval run.
const removeScript = readFileSync(fileURLToPath(new URL("remove-artifacts.sh", import.meta.url)), "utf8")
// A stand-in for gh, for remove-artifacts.sh, which answers the exact calls
// alone, of the run o/r's run 7, and fails any other: each
// artifact's name lists one id of this run's, 1 for macos-unsigned, 2 for
// macos-signed, 3 for release-files, 4 for windows-unsigned and 5 for
// windows-signed, until it is deleted; a deletion
// records its id, but for an id matching FAKE_STAYS, which stays listed; a
// deleted id is still listed the first two times its name is listed again
// when FAKE_LATE is set; a call whose arguments match FAKE_FAILS fails; and
// the first call whose arguments match FAKE_FAILS_ONCE fails, as GitHub's API
// can for a moment.
// The stand-in for sleep returns at once.
const standIns = mkdtempSync(join(tmpdir(), "test-release-workflow-"))
process.on("exit", () => rmSync(standIns, { recursive: true, force: true }))
writeFileSync(
  join(standIns, "gh"),
  [
    "#!/usr/bin/env bash",
    "if [[ -n $FAKE_FAILS && \"$*\" =~ $FAKE_FAILS ]]; then echo \"HTTP 503\" >&2; exit 1; fi",
    "if [[ -n $FAKE_FAILS_ONCE && \"$*\" =~ $FAKE_FAILS_ONCE && ! -e $FAKE_DELETED.failed ]]; then",
    "  touch \"$FAKE_DELETED.failed\"",
    "  echo \"HTTP 503\" >&2",
    "  exit 1",
    "fi",
    "listed() {",
    "  if ! grep -qx \"$1\" \"$FAKE_DELETED\" 2>/dev/null; then echo \"$1\"; return; fi",
    "  [[ -n $FAKE_LATE ]] || return 0",
    "  echo \"$1\" >>\"$FAKE_DELETED.reads\"",
    "  (($(grep -cx \"$1\" \"$FAKE_DELETED.reads\") <= 2)) && echo \"$1\" || true",
    "}",
    "case \"$*\" in",
    "  \"api repos/o/r/actions/runs/7/artifacts?name=macos-unsigned --jq .artifacts[].id\") listed 1 ;;",
    "  \"api repos/o/r/actions/runs/7/artifacts?name=macos-signed --jq .artifacts[].id\") listed 2 ;;",
    "  \"api repos/o/r/actions/runs/7/artifacts?name=release-files --jq .artifacts[].id\") listed 3 ;;",
    "  \"api repos/o/r/actions/runs/7/artifacts?name=windows-unsigned --jq .artifacts[].id\") listed 4 ;;",
    "  \"api repos/o/r/actions/runs/7/artifacts?name=windows-signed --jq .artifacts[].id\") listed 5 ;;",
    "  \"api -X DELETE repos/o/r/actions/artifacts/\"[12345])",
    "    last=${!#} && id=${last##*/}",
    "    echo \"$id\" >>\"$FAKE_DELETED.calls\"",
    "    if [[ -z $FAKE_STAYS || ! $id =~ $FAKE_STAYS ]]; then echo \"$id\" >>\"$FAKE_DELETED\"; fi",
    "    ;;",
    "  *) echo \"gh: a call the step does not make: $*\" >&2; exit 1 ;;",
    "esac",
    ""
  ].join("\n")
)
chmodSync(join(standIns, "gh"), 0o755)
writeFileSync(join(standIns, "sleep"), "#!/usr/bin/env bash\n")
chmodSync(join(standIns, "sleep"), 0o755)
// The script's text <run>, under bash -e, with the stand-in's <fake>
// settings: the ids it deleted, joined, and its status. Each is run once,
// since most edits leave the script's text as it is.
const deletionRuns = new Map()
const deletionRun = (run, fake) => {
  const key = JSON.stringify([run, fake])
  if (!deletionRuns.has(key)) deletionRuns.set(key, freshDeletionRun(run, fake))
  return deletionRuns.get(key)
}
const freshDeletionRun = (run, fake) => {
  const deleted = join(standIns, "deleted")
  rmSync(deleted, { force: true })
  rmSync(`${deleted}.reads`, { force: true })
  rmSync(`${deleted}.failed`, { force: true })
  rmSync(`${deleted}.calls`, { force: true })
  const result = spawnSync("bash", ["-e", "-c", run], {
    env: {
      PATH: `${standIns}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "7",
      FAKE_FAILS: fake.fails ?? "",
      FAKE_FAILS_ONCE: fake.failsOnce ?? "",
      FAKE_STAYS: fake.stays ?? "",
      FAKE_LATE: fake.late ? "1" : "",
      FAKE_DELETED: deleted
    },
    encoding: "utf8"
  })
  let ids = ""
  try {
    // Each id once, in the order first deleted, since an id still listed is deleted again.
    ids = [...new Set(readFileSync(deleted, "utf8").trim().split("\n"))].join(",")
  } catch {
    ids = ""
  }
  let calls = []
  try {
    calls = readFileSync(`${deleted}.calls`, "utf8").trim().split("\n")
  } catch {
    calls = []
  }
  return { deleted: ids, status: result.status, calls }
}
// Each case of the script: the stand-in's settings, the ids then deleted, and its status.
const deletions = [
  { fake: {}, deleted: "1,2,4,5,3", status: 0 },
  { fake: { fails: "artifacts/1$" }, deleted: "2,4,5,3", status: 1 },
  { fake: { fails: "name=macos-unsigned" }, deleted: "2,4,5,3", status: 1 },
  { fake: { fails: "artifacts/2$" }, deleted: "1,4,5,3", status: 1 },
  { fake: { fails: "artifacts/4$" }, deleted: "1,2,5,3", status: 1 },
  { fake: { fails: "name=windows-signed" }, deleted: "1,2,4,3", status: 1 },
  { fake: { fails: "artifacts/3$" }, deleted: "1,2,4,5", status: 1 },
  { fake: { fails: "name=release-files" }, deleted: "1,2,4,5", status: 1 },
  { fake: { late: true }, deleted: "1,2,4,5,3", status: 0 },
  // One that stays listed: deleted, then again before each listing but the last, which gives the verdict.
  { fake: { stays: "^5$" }, deleted: "1,2,4,3", status: 1, attempts: { "5": 7 } },
  // A deletion refused once is made again while the id is still listed, and the script passes.
  { fake: { failsOnce: "artifacts/4$" }, deleted: "1,2,5,3,4", status: 0 },
  { fake: { failsOnce: "name=release-files" }, deleted: "1,2,4,5,3", status: 0 }
]

// A run of a step's script <run> under bash -e, as GitHub runs it, with
// RUNNER_TEMP at <temp> and the env <env>: its status, and what it wrote to
// GITHUB_OUTPUT.
const stepRun = (run, temp, env = {}) => {
  const output = join(temp, "github-output")
  rmSync(output, { force: true })
  const result = spawnSync("bash", ["-e", "-c", run], {
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, ...env },
    encoding: "utf8"
  })
  let written = ""
  try {
    written = readFileSync(output, "utf8")
  } catch {
    written = ""
  }
  return { status: result.status, output: written }
}
// The release's files as gather-release.sh leaves them, in <temp>.
const gathered = (temp) => {
  mkdirSync(join(temp, "release"))
  for (const name of ["xrio-browser-1.2.3.4-linux-x64.tar.xz", "SHA256SUMS", "release-list.unsigned.json"]) {
    writeFileSync(join(temp, "release", name), `${name}\n`)
  }
  writeFileSync(join(temp, "notes.md"), "notes\n")
}
// A stand-in for sha256sum, first on PATH, which records each call's
// arguments in FAKE_SHA_CALLS and then runs the real one.
const realSha256sum = spawnSync("bash", ["-c", "command -v sha256sum"], { encoding: "utf8" }).stdout.trim()
const shaStandIns = join(standIns, "sha256sum-stand-in")
mkdirSync(shaStandIns)
writeFileSync(
  join(shaStandIns, "sha256sum"),
  `#!/usr/bin/env bash\necho "$*" >>"$FAKE_SHA_CALLS"\nexec ${JSON.stringify(realSha256sum)} "$@"\n`
)
chmodSync(join(shaStandIns, "sha256sum"), 0o755)
// Rule 14's cases of draft's check, each a change to what list made: what it
// does, the change, and the SHA-256 it is given in place of list's, if any.
const handOffs = [
  { what: "a file changed", change: (handed) => appendFileSync(join(handed, "release", "SHA256SUMS"), "more\n") },
  {
    what: "a file the manifest does not name",
    change: (handed) => writeFileSync(join(handed, "release", "extra.tar.xz"), "")
  },
  { what: "a file it names missing", change: (handed) => rmSync(join(handed, "notes.md")) },
  { what: "another manifest's SHA-256", change: () => {}, given: "0".repeat(64) },
  { what: "no SHA-256", change: () => {}, given: "" }
]
// What rule 14 finds when list's manifest step <write> and draft's check
// <check> are run: list's on gathered files, draft's on what it made, as
// made and changed by each case above.
const handOffRuns = new Map()
const handOffProblems = (write, check) => {
  const key = JSON.stringify([write, check])
  if (!handOffRuns.has(key)) handOffRuns.set(key, freshHandOffProblems(write, check))
  return handOffRuns.get(key)
}
const freshHandOffProblems = (write, check) => {
  const found = []
  const listTemp = mkdtempSync(join(standIns, "list-"))
  gathered(listTemp)
  const written = stepRun(write, listTemp)
  const sum = written.output.match(/^sha256=([0-9a-f]{64})$/mu)?.[1]
  const handed = join(listTemp, "handed")
  let manifest = ""
  try {
    manifest = readFileSync(join(handed, "manifest"), "utf8")
  } catch {
    manifest = ""
  }
  const names = manifest.trim().split("\n").map((line) => line.replace(/^[0-9a-f]{64} {2}/u, "")).toSorted()
  const expected = [
    "./notes.md",
    "./release/SHA256SUMS",
    "./release/release-list.unsigned.json",
    "./release/xrio-browser-1.2.3.4-linux-x64.tar.xz"
  ]
  if (written.status !== 0 || sum === undefined || JSON.stringify(names) !== JSON.stringify(expected)) {
    return ["14: list's manifest step does not name every file it hands on, with its own SHA-256 as output"]
  }
  const checked = (change, given) => {
    const draftTemp = mkdtempSync(join(standIns, "draft-"))
    cpSync(handed, join(draftTemp, "handed"), { recursive: true })
    change(join(draftTemp, "handed"))
    return stepRun(check, draftTemp, { SHA256: given ?? sum }).status
  }
  if (checked(() => {}) !== 0) found.push("14: draft's check refuses what list made")
  for (const { what, change, given } of handOffs) {
    if (checked(change, given) === 0) found.push(`14: draft's check passes ${what}`)
  }
  // A manifest that also names a file outside the artifact, with the SHA-256
  // of that manifest given, as a job list that wrote both could give them.
  const draftTemp = mkdtempSync(join(standIns, "draft-"))
  cpSync(handed, join(draftTemp, "handed"), { recursive: true })
  writeFileSync(join(draftTemp, "outside"), "outside\n")
  const outsideSum = createHash("sha256").update("outside\n").digest("hex")
  appendFileSync(join(draftTemp, "handed", "manifest"), `${outsideSum}  ../outside\n`)
  const outsideManifest = createHash("sha256").update(readFileSync(join(draftTemp, "handed", "manifest"))).digest("hex")
  const calls = join(draftTemp, "sha256sum-calls")
  const outside = stepRun(check, draftTemp, {
    SHA256: outsideManifest,
    PATH: `${shaStandIns}:${process.env.PATH}`,
    FAKE_SHA_CALLS: calls
  })
  let called = ""
  try {
    called = readFileSync(calls, "utf8")
  } catch {
    called = ""
  }
  if (outside.status === 0 || called.split("\n").includes("--check --strict manifest")) {
    found.push("14: draft's check reads the paths a manifest names before it holds them to the artifact's files")
  }
  return found
}

// Stand-ins for windows-approval's step, on a clock of their own, the
// seconds in FAKE_CLOCK, which date +%s reads. gh answers the exact calls
// alone, of the run o/r's run 7, and fails any other, recording each in
// FAKE_CALLS with the clock's time: a read of the run's jobs, filtered to
// windows' state, gives the next of FAKE_STATES' comma-separated states, the
// last again once they run out, and fails for the state "fail"; it takes
// FAKE_READ_SECONDS on the clock, or, under timeout, at most its limit, and
// then fails as timeout's limit does. A cancel of the run fails, as GitHub's
// API can for a moment, while the cancels made are no more than
// FAKE_CANCEL_FAILS. Each artifact's name lists one id, as for
// remove-artifacts.sh above, until a deletion of it. timeout passes its
// limit on to gh; sleep records its seconds and moves the clock on.
const approvalStandIns = join(standIns, "approval-stand-in")
mkdirSync(approvalStandIns)
const approvalStandInScripts = {
  gh: [
    "#!/usr/bin/env bash",
    "now=$(<\"$FAKE_CLOCK\")",
    "record() { echo \"$1 $now\" >>\"$FAKE_CALLS\"; }",
    "files=\"the release's files, gathered and checked\"",
    "read_filter='.jobs[] | select(.name == \"the Windows files, signed\" or .name == \"'\"$files\"'\") "
    + "| [.name, .status, .completed_at // \"\"] | @tsv'",
    "case \"$*\" in",
    "  \"api repos/o/r/actions/runs/7/jobs?per_page=100 --jq $read_filter\")",
    "    record read",
    "    took=${FAKE_READ_SECONDS:-0}",
    "    if [[ -n ${FAKE_TIMEOUT:-} ]] && ((took > FAKE_TIMEOUT)); then",
    "      echo $((now + FAKE_TIMEOUT)) >\"$FAKE_CLOCK\"",
    "      exit 124",
    "    fi",
    "    echo $((now + took)) >\"$FAKE_CLOCK\"",
    "    IFS=, read -ra states <<<\"$FAKE_STATES\"",
    "    reads=$(grep -c '^read ' \"$FAKE_CALLS\")",
    "    state=${states[reads - 1]:-${states[-1]:-}}",
    "    if [[ $state == fail ]]; then echo \"HTTP 503\" >&2; exit 1; fi",
    "    if [[ -n $state ]]; then printf 'the Windows files, signed\\t%s\\t\\n' \"$state\"; fi",
    "    if [[ $FAKE_FILES_ENDED != missing ]]; then",
    "      if [[ $FAKE_FILES_ENDED == null ]]; then ended=''; else ended=$FAKE_FILES_ENDED; fi",
    "      printf '%s\\tcompleted\\t%s\\n' \"$files\" \"$ended\"",
    "    fi",
    "    ;;",
    "  \"api -X POST repos/o/r/actions/runs/7/cancel\")",
    "    record cancel",
    "    if (($(grep -c '^cancel ' \"$FAKE_CALLS\") <= ${FAKE_CANCEL_FAILS:-0})); then echo \"HTTP 503\" >&2; exit 1; fi",
    "    ;;",
    "  \"api repos/o/r/actions/runs/7/artifacts?name=\"*\" --jq .artifacts[].id\")",
    "    name=${2#*name=}",
    "    ids=(macos-unsigned macos-signed release-files windows-unsigned windows-signed)",
    "    for at in \"${!ids[@]}\"; do",
    "      if [[ ${ids[at]} == \"$name\" ]] && ! grep -qx \"delete $((at + 1)) .*\" \"$FAKE_CALLS\"; then echo $((at + 1)); fi",
    "    done",
    "    ;;",
    "  \"api -X DELETE repos/o/r/actions/artifacts/\"[12345])",
    "    id=${4##*/}",
    "    if [[ $id == \"${FAKE_DELETE_FAILS_ONCE:-}\" ]] && ! grep -q '^refused-delete ' \"$FAKE_CALLS\"; then",
    "      record \"refused-delete $id\"",
    "      echo \"HTTP 503\" >&2",
    "      exit 1",
    "    fi",
    "    record \"delete $id\"",
    "    ;;",
    "  *) echo \"gh: a call the step does not make: $*\" >&2; exit 1 ;;",
    "esac",
    ""
  ],
  date: [
    "#!/usr/bin/env bash",
    "if [[ $# == 3 && $1 == -d && $3 == +%s ]]; then exec \"$FAKE_REAL_DATE\" -d \"$2\" +%s; fi",
    "if [[ $* != +%s ]]; then echo \"date: a call the step does not make: $*\" >&2; exit 1; fi",
    "cat \"$FAKE_CLOCK\"",
    ""
  ],
  timeout: ["#!/usr/bin/env bash", "FAKE_TIMEOUT=$1 exec \"${@:2}\"", ""],
  sleep: [
    "#!/usr/bin/env bash",
    "echo \"$1\" >>\"$FAKE_SLEPT\"",
    "echo $(($(<\"$FAKE_CLOCK\") + $1)) >\"$FAKE_CLOCK\"",
    ""
  ]
}
for (const [name, lines] of Object.entries(approvalStandInScripts)) {
  writeFileSync(join(approvalStandIns, name), lines.join("\n"))
  chmodSync(join(approvalStandIns, name), 0o755)
}
// The clock's time when the step starts, and the real date, which reads
// files' end as GitHub gives it.
const approvalStart = 1_800_000_000
const realDate = spawnSync("bash", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim()
// A time <seconds> from the step's start, as GitHub gives a job's end.
const githubTime = (seconds) => new Date((approvalStart + seconds) * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z")
// A read that hangs, cut by the step's own limit on a read.
const hangs = 100_000
// Each case of the step: windows' states as read in turn, how many cancels
// GitHub refuses first, and the seconds each read takes; how many reads it
// makes, how many cancels it asks for, its status, and the seconds it
// sleeps, for a window of 60 minutes: a read at the start and one a minute
// after, to the window's end, then the five artifacts deleted and a cancel,
// asked again every 30 seconds while refused, ten times in all. An empty
// state is a run with no such job. files ended at the step's start, but
// where a case says it ended <late> seconds before, the job's runner having
// started late; or its end cannot be read, when the window runs from the
// step's start and the log says so.
const approvals = [
  { states: "in_progress", reads: 1, cancels: 0, status: 0, slept: 0 },
  { states: "completed", reads: 1, cancels: 0, status: 0, slept: 0 },
  { states: "waiting,waiting,queued,in_progress", reads: 4, cancels: 0, status: 0, slept: 180 },
  { states: "fail,in_progress", reads: 2, cancels: 0, status: 0, slept: 60, fallback: true, anchored: true },
  // Started in the window's last minute: read once more at its end, not cancelled.
  {
    states: Array.from({ length: 60 }, () => "waiting").concat("in_progress").join(","),
    reads: 61,
    cancels: 0,
    status: 0,
    slept: 3600
  },
  { states: "waiting", reads: 61, cancels: 1, status: 1, slept: 3600 },
  { states: "queued", reads: 61, cancels: 1, status: 1, slept: 3600 },
  { states: "fail", reads: 61, cancels: 1, status: 1, slept: 3600, fallback: true },
  { states: "", reads: 61, cancels: 1, status: 1, slept: 3600 },
  // A cancel refused twice is taken on the third ask; one refused every time is asked ten times.
  { states: "waiting", cancelFails: 2, reads: 61, cancels: 3, status: 1, slept: 3600 + 60 },
  { states: "waiting", cancelFails: 10, reads: 61, cancels: 10, status: 1, slept: 3600 + 300, refused: true },
  // Reads of 15 seconds: one every 75, the 49th ending past the window's end.
  { states: "waiting", readSeconds: 15, reads: 49, cancels: 1, status: 1, slept: 48 * 60 },
  // Reads that hang, each cut at 20 seconds, and every cancel refused.
  {
    states: "waiting",
    readSeconds: hangs,
    cancelFails: 10,
    reads: 46,
    cancels: 10,
    status: 1,
    slept: 45 * 60 + 300,
    refused: true,
    // files' end comes with the same reads, so it is never read, and the window runs from the step's start.
    fallback: true
  },
  // A runner that started this job five minutes after files ended: the window still ends 60 minutes after files.
  { states: "waiting", late: 300, reads: 56, cancels: 1, status: 1, slept: 55 * 60 },
  { states: "waiting,in_progress", late: 300, reads: 2, cancels: 0, status: 0, slept: 60 },
  // Its first read refused: the window runs from the step's start until the next read gives files' end.
  {
    states: "fail,waiting",
    late: 300,
    reads: 56,
    cancels: 1,
    status: 1,
    slept: 55 * 60,
    fallback: true,
    anchored: true
  },
  // files' end unreadable, or not a time, or later than now: the window runs from the step's start, said in the log.
  { states: "waiting", filesEnded: "missing", reads: 61, cancels: 1, status: 1, slept: 3600, fallback: true },
  { states: "waiting", filesEnded: "null", reads: 61, cancels: 1, status: 1, slept: 3600, fallback: true },
  { states: "waiting", filesEnded: githubTime(600), reads: 61, cancels: 1, status: 1, slept: 3600, fallback: true },
  // A deletion GitHub refuses once is made again on the read-back, 10 s later, with every cancel refused.
  {
    states: "waiting",
    deleteFailsOnce: "4",
    cancelFails: 10,
    reads: 61,
    cancels: 10,
    status: 1,
    slept: 3600 + 10 + 300,
    refused: true
  }
]
const approvalRuns = new Map()
const approvalProblems = (run, script, limit) => {
  const key = JSON.stringify([run, script, limit])
  if (!approvalRuns.has(key)) approvalRuns.set(key, freshApprovalProblems(run, script, limit))
  return approvalRuns.get(key)
}
// What rule 18 finds when the step <run> is run with <script> as
// remove-artifacts.sh, in a job whose time limit is <limit> minutes.
const freshApprovalProblems = (run, script, limit) => {
  const found = []
  for (const expected of approvals) {
    const temp = mkdtempSync(join(standIns, "approval-"))
    const calls = join(temp, "calls")
    const sleeps = join(temp, "slept")
    const clock = join(temp, "clock")
    writeFileSync(calls, "")
    writeFileSync(sleeps, "")
    writeFileSync(clock, `${approvalStart}\n`)
    mkdirSync(join(temp, "infra", "release"), { recursive: true })
    writeFileSync(join(temp, "infra", "release", "remove-artifacts.sh"), script)
    const ran = spawnSync("bash", ["-e", "-c", run], {
      cwd: temp,
      env: {
        PATH: `${approvalStandIns}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "o/r",
        GITHUB_RUN_ID: "7",
        FAKE_STATES: expected.states,
        FAKE_CANCEL_FAILS: String(expected.cancelFails ?? 0),
        FAKE_READ_SECONDS: String(expected.readSeconds ?? 0),
        FAKE_FILES_ENDED: expected.filesEnded ?? githubTime(-(expected.late ?? 0)),
        FAKE_DELETE_FAILS_ONCE: expected.deleteFailsOnce ?? "",
        FAKE_REAL_DATE: realDate,
        FAKE_CALLS: calls,
        FAKE_SLEPT: sleeps,
        FAKE_CLOCK: clock
      },
      encoding: "utf8"
    })
    const made = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => {
      const [what, at] = [line.slice(0, line.lastIndexOf(" ")), Number(line.slice(line.lastIndexOf(" ") + 1))]
      return { what, at: at - approvalStart }
    })
    const ended = Number(readFileSync(clock, "utf8")) - approvalStart
    const slept = readFileSync(sleeps, "utf8").split("\n").filter(Boolean).reduce((sum, each) => sum + Number(each), 0)
    const deleted = made.filter(({ what }) => what.startsWith("delete ")).map(({ what }) => what.slice(7))
    const actual = {
      reads: made.filter(({ what }) => what === "read").length,
      cancels: made.filter(({ what }) => what === "cancel").length,
      status: ran.status,
      slept,
      deleted: deleted.toSorted().join(",")
    }
    const timedOut = expected.cancels > 0
    const held = {
      reads: expected.reads,
      cancels: expected.cancels,
      status: expected.status,
      slept: expected.slept,
      deleted: timedOut ? "1,2,3,4,5" : ""
    }
    // Every deletion comes after the last read, and every cancel after the last deletion.
    const order = made.map(({ what }) => what === "read" ? 0 : what === "cancel" ? 2 : 1)
    const inOrder = order.every((rank, at) => at === 0 || rank >= order[at - 1])
    // The window's end, 60 minutes after files ended, then at most a minute's sleep and a read of 20 seconds.
    const windowEnd = 3600 - (expected.late ?? 0)
    const first = made.find(({ what }) => what !== "read")
    const onTime = first === undefined || (first.at >= windowEnd && first.at <= windowEnd + 60 + 20)
    // A cancel never taken says so, and what a person does: cancel the run, and delete each artifact still listed.
    const refusal = ran.stdout.split("\n").find((line) => line.includes("refused the cancel of the run ten times")) ??
      ""
    const fellBack = ran.stdout.includes(
          "could not be read: the window runs from this job's start until a read gives it."
        ) === Boolean(expected.fallback)
      && ran.stdout.includes("The window is 60 minutes from ") === (expected.anchored ?? !expected.fallback)
    const told = fellBack && (!expected.refused || (
      refusal.includes("so the run is not cancelled. Cancel it by hand now")
      && ["macos-unsigned", "macos-signed", "windows-unsigned", "windows-signed", "release-files"].every((name) =>
        refusal.includes(` ${name}`)
      )
    ))
    if (JSON.stringify(actual) !== JSON.stringify(held) || !inOrder || !onTime || !told || ended > limit * 60) {
      found.push(
        `18: windows-approval, with windows ${JSON.stringify(expected.states)}, ${
          expected.cancelFails ?? 0
        } cancels refused and reads of ${expected.readSeconds ?? 0} s, gave ${JSON.stringify(actual)}, not ${
          JSON.stringify(held)
        }, did not say what a person does when the cancel is refused, or called out of order, began deleting or cancelling at ${
          first?.at ?? "no"
        } s, not within 80 s `
          + `of the window's end, or ended at ${ended} s, past the job's limit of ${limit} minutes`
      )
    }
  }
  return found
}

// Rule 17's cases of files' step that takes the Windows archive's files, run
// as GitHub runs it from the repository's root, each with the archives the
// release holds: what it must give, as GITHUB_OUTPUT's lines, or that it
// fails and gives nothing. The archives are written by the fixture of
// test-take-windows-files.py, one unsigned PE file for each name of a list.
const root = fileURLToPath(new URL("../..", import.meta.url))
const signedFiles = join(root, "infra/release/windows/signed-files.txt")
const windowsArchive = (archive, list) =>
  execFileSync("python3", ["-I", join(root, "infra/release/fixtures/windows_archive.py"), archive, list])
const windowsTakeRuns = new Map()
const windowsTakeProblems = (run) => {
  if (!windowsTakeRuns.has(run)) windowsTakeRuns.set(run, freshWindowsTakeProblems(run))
  return windowsTakeRuns.get(run)
}
const freshWindowsTakeProblems = (run) => {
  const found = []
  const name = "xrio-browser-1.2.3.4-win32-x64.tar.xz"
  const shortList = join(standIns, "short-list.txt")
  writeFileSync(shortList, readFileSync(signedFiles, "utf8").replace(/^chrome\.exe\n/mu, ""))
  const cases = [
    { what: "a release without a Windows archive", archives: [] },
    { what: "a release with a Windows archive of the listed files", archives: [[name, signedFiles]], takes: true },
    {
      what: "a release with two Windows archives",
      archives: [[name, signedFiles], ["xrio-browser-1.2.3.4-win32-arm64.tar.xz", signedFiles]],
      fails: true
    },
    { what: "a Windows archive without a listed file", archives: [[name, shortList]], fails: true }
  ]
  for (const { what, archives, takes = false, fails = false } of cases) {
    const temp = mkdtempSync(join(standIns, "windows-"))
    mkdirSync(join(temp, "release"))
    writeFileSync(join(temp, "release", "xrio-browser-1.2.3.4-linux-x64.tar.xz"), "linux\n")
    for (const [archive, list] of archives) windowsArchive(join(temp, "release", archive), list)
    const output = join(temp, "github-output")
    const ran = spawnSync("bash", ["-e", "-c", run], {
      cwd: root,
      env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
      encoding: "utf8"
    })
    let written = ""
    try {
      written = readFileSync(output, "utf8")
    } catch {
      written = ""
    }
    let expected = ""
    if (takes) {
      try {
        const manifest = readFileSync(join(temp, "windows-unsigned", "manifest.txt"))
        const lines = manifest.toString().trim().split("\n")
        if (lines.length === 12) {
          expected = `name=${name}\nmanifest=${createHash("sha256").update(manifest).digest("hex")}\n`
        }
      } catch {
        expected = "a manifest"
      }
    }
    if ((ran.status !== 0) !== fails || written !== expected) {
      found.push(`17: files' Windows step, for ${what}, ended ${ran.status} and gave ${JSON.stringify(written)}`)
    }
  }
  return found
}

// Whether <step> checks out remove-artifacts.sh alone, keeping the token
// out of Git's settings; and whether <step> runs it, with the token as
// GITHUB_TOKEN alone.
const scriptCheckedOut = (step) =>
  step?.uses?.startsWith("actions/checkout@") && JSON.stringify(step.with) === JSON.stringify({
      "persist-credentials": false,
      "sparse-checkout": "infra/release/remove-artifacts.sh",
      "sparse-checkout-cone-mode": false
    })
const runsScript = (step) =>
  step?.run?.trim() === "bash infra/release/remove-artifacts.sh"
  && JSON.stringify(step.env) === JSON.stringify({ GITHUB_TOKEN: "${{ github.token }}" })
// What breaks the rules in the workflow's text <text>, with <script> as
// remove-artifacts.sh.
const problems = (text, script = removeScript) => {
  const found = []
  const workflow = parse(text)
  const jobs = workflow.jobs ?? {}

  // 1. The tag push alone.
  const on = workflow.on ?? {}
  const events = Object.keys(on)
  if (events.length !== 1 || events[0] !== "push") {
    found.push(`1: it starts on ${events.join(", ")}, not a tag's push alone`)
  }
  const push = on.push ?? {}
  if (Object.keys(push).join() !== "tags" || !Array.isArray(push.tags)) {
    found.push("1: its push is not of tags alone")
  } else {
    try {
      const patterns = push.tags.map((pattern) => tagPattern(String(pattern)))
      const taken = (tag) => patterns.some((pattern) => pattern.test(tag))
      for (const tag of tagsTaken) if (!taken(tag)) found.push(`1: the tag ${tag} does not start it`)
      for (const tag of tagsLeft) if (taken(tag)) found.push(`1: the tag ${tag} starts it`)
      const ruled = environmentPattern(environmentRule)
      for (const tag of [...tagsTaken, ...tagsLeft]) {
        if (taken(tag) && !ruled.test(tag)) {
          found.push(`16: the tag ${tag} starts it, and the environment's rule does not take it`)
        }
      }
      for (const tag of environmentTakesWorkflowLeaves) {
        if (taken(tag)) {
          found.push(`16: the tag ${tag} starts it, and only the environment's rule, which takes it, is left`)
        }
      }
    } catch (error) {
      found.push(`1: ${error instanceof Error ? error.message : "a pattern cannot be read"}`)
    }
  }

  // 7. One run at a time.
  const concurrency = workflow.concurrency ?? {}
  if (concurrency.group !== "release" || concurrency["cancel-in-progress"] !== false) {
    found.push("7: release runs are not one at a time, whatever their tag, with none in progress cancelled")
  }

  // 2. Permissions.
  if (JSON.stringify(workflow.permissions) !== "{}") found.push("2: the workflow gives a permission")
  const permissions = (name) => JSON.stringify(jobs[name]?.permissions ?? null)
  for (const name of ["files", "list", "sign", "macos", "windows", "windows-verify"]) {
    if (permissions(name) !== JSON.stringify({ "contents": "read" })) found.push(`2: ${name} holds other permissions`)
  }
  if (permissions("draft") !== JSON.stringify({ "contents": "write" })) found.push("2: draft holds other permissions")
  if (permissions("attest") !== JSON.stringify({ "id-token": "write", "attestations": "write" })) {
    found.push("2: attest holds other permissions")
  }
  if (permissions("upload-list") !== JSON.stringify({ "contents": "write" })) {
    found.push("2: upload-list holds other permissions")
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (name === "attest") continue
    const held = job.permissions ?? {}
    if ("id-token" in held || "attestations" in held) found.push(`2: ${name} holds id-token or attestations`)
  }
  for (const name of ["remove-artifacts", "windows-approval"]) {
    if (permissions(name) !== JSON.stringify({ "actions": "write", "contents": "read" })) {
      found.push(`2: ${name} holds other permissions than actions: write and contents: read`)
    }
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (!["remove-artifacts", "windows-approval"].includes(name) && "actions" in (job.permissions ?? {})) {
      found.push(`2: ${name} holds actions`)
    }
  }

  // 3. Attest's condition, and what it runs.
  const attest = jobs.attest ?? {}
  if (attest.if !== attestCondition) {
    found.push("3: attest runs other than when the repository is public and draft passed, macos skipped or not")
  }
  if (attest.needs !== "draft") found.push("3: attest does not wait for draft")
  const attestSteps = attest.steps ?? []
  const attestUses = attestSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (JSON.stringify(attestUses) !== JSON.stringify(["actions/attest"])) found.push("3: attest uses another action")
  const attestRuns = attestSteps.filter((step) => step.run)
  if (
    attestSteps.length !== 2 || attestRuns.length !== 1
    || attestRuns[0].run.trim() !== "printf '%s\\n' \"$SUMS\" >\"$RUNNER_TEMP/SHA256SUMS\""
  ) {
    found.push("3: attest runs more than writing SHA256SUMS and the attestation")
  }
  const said = (jobs.draft?.steps ?? []).filter((step) =>
    step.if === isPrivate && /no attestation/iu.test(step.run ?? "")
  )
  if (said.length !== 1) found.push("3: a private run does not say why no attestation is made")

  // 4. Every action pinned by its commit.
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u.test(step.uses)) found.push(`4: ${name} uses ${step.uses}`)
    }
  }

  // 5. The secrets in two steps' env alone; the token in three steps' env alone.
  const secretSteps = Object.entries(jobs).flatMap(([name, job]) =>
    (job.steps ?? []).filter((step) => JSON.stringify(step).includes("secrets.")).map((step) => ({ name, step }))
  )
  // Each step given secrets, as its job, its env, its condition and what it runs.
  const expectedSecretSteps = [
    { name: "macos", env: secretsEnv(macosSecrets), if: isPublic, run: developerIdRun },
    { name: "windows", env: secretsEnv(windowsSecrets), if: null, run: "infra/release/windows/sign-in.ps1" },
    { name: "sign", env: secretsEnv(["RELEASE_LIST_SIGNING_KEY"]), if: isPublic, run: signRun }
  ]
  const actualSecretSteps = secretSteps.map(({ name, step }) => ({
    name,
    env: step.env ?? {},
    if: step.if ?? null,
    run: (step.run ?? "").trim()
  }))
  if (JSON.stringify(actualSecretSteps) !== JSON.stringify(expectedSecretSteps)) {
    found.push(
      "5: a secret reaches another step than sign's that signs the list, macos's that signs the app and windows's sign-in"
    )
  }
  // GitHub reads a context's name in any case, and as secrets[...] or toJSON(secrets) as well as secrets.<name>.
  const secretsGiven = macosSecrets.length + 1 + windowsSecrets.length
  if (secretsNamed(text) !== secretsGiven || secretsNamed(stringsOf(workflow).join("\n")) !== secretsGiven) {
    found.push("5: a secret is named outside those steps' env")
  }
  if (JSON.stringify(workflow.env ?? {}).includes("secrets.")) {
    found.push("5: the workflow gives a secret to every step")
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (JSON.stringify(job.env ?? {}).includes("secrets.")) found.push(`5: ${name} gives a secret to every step`)
  }
  const tokenSteps = []
  for (const [name, job] of Object.entries(jobs)) {
    if (JSON.stringify(job.env ?? {}).includes("github.token")) found.push(`5: ${name} gives the token to every step`)
    for (const step of job.steps ?? []) {
      const env = step.env ?? {}
      if (JSON.stringify(step.with ?? {}).includes("github.token") || (step.run ?? "").includes("github.token")) {
        found.push(`5: a step of ${name} names the token outside its env`)
      }
      for (const [key, value] of Object.entries(env)) {
        if (String(value).includes("github.token") && key !== "GITHUB_TOKEN") found.push(`5: the token is in ${key}`)
      }
      if (env.GITHUB_TOKEN !== undefined) {
        tokenSteps.push(["remove-artifacts", "windows-approval"].includes(name) ? name : step.run ?? "")
      }
    }
  }
  if (JSON.stringify(workflow.env ?? {}).includes("github.token")) {
    found.push("5: the workflow gives the token to every step")
  }
  const callers = tokenSteps.map((run) =>
    run.match(
      /infra\/release\/(earlier-list|upload-draft|upload-signed-list)\.sh|infra\/release\/windows\/(check-public)\.ps1/u
    )
      ?.slice(1).find(Boolean) ?? run
  )
  if (
    JSON.stringify(callers.toSorted((a, b) => a.localeCompare(b)))
      !== JSON.stringify([
        "check-public",
        "check-public",
        "earlier-list",
        "remove-artifacts",
        "upload-draft",
        "upload-signed-list",
        "windows-approval"
      ])
  ) {
    found.push(`5: the token reaches other steps than the seven that call GitHub's API: ${callers.join(" | ")}`)
  }

  // 6. What is gathered, and what is uploaded.
  const fileSteps = jobs.files?.steps ?? []
  const tagCheck = fileSteps[1]
  const gatherStep = fileSteps.find((step) => step.id === "gather")
  if (
    !fileSteps[0]?.uses?.startsWith("actions/checkout@")
    || fileSteps[0].with?.["fetch-depth"] !== ancestryDepth
    || tagCheck?.name !== ancestryStepName
    || tagCheck.if !== isPublic
    || tagCheck.run !== "git merge-base --is-ancestor \"$GITHUB_SHA\" refs/remotes/origin/main"
    || fileSteps.indexOf(gatherStep) <= 1 || gatherStep.if !== undefined
  ) {
    found.push("6: public tags must be on main before files are gathered")
  }
  const runsOf = (name) => (jobs[name]?.steps ?? []).map((step) => step.run ?? "").join("\n")
  const runs = runsOf("list")
  const gatherRun =
    "bash infra/release/gather-release.sh \"$TAG\" \"/opt/xrio/releases/$TAG\" \"$RUNNER_TEMP/release\" \\\n"
    + "  \"$RUNNER_TEMP/notes.md\" \"$GITHUB_OUTPUT\" >"
  for (const name of ["files", "list"]) {
    const gathering = (jobs[name]?.steps ?? []).find((step) => step.id === "gather") ?? {}
    if (!(gathering.run ?? "").startsWith(gatherRun) || gathering.env?.TAG !== "${{ github.ref_name }}") {
      found.push(`6: ${name} does not gather the files with gather-release.sh`)
    }
  }
  if (jobs.files?.outputs?.sums !== "${{ steps.gather.outputs.sums }}") found.push("6: files does not give its sums")
  if (jobs.draft?.outputs?.sums !== "${{ steps.sums.outputs.sums }}") found.push("6: draft does not give its sums")
  const draftOrder = jobs.draft?.steps ?? []
  const sumsStep = draftOrder.find((step) => step.id === "sums") ?? {}
  const sumsRun = "{\n  echo \"sums<<SHA256SUMS\"\n  cat \"$RUNNER_TEMP/handed/release/SHA256SUMS\"\n"
    + "  echo SHA256SUMS\n} >>\"$GITHUB_OUTPUT\""
  const checkedAt = draftOrder.findIndex((step) => step.name === handOffCheckName)
  const sumsAt = draftOrder.indexOf(sumsStep)
  const uploadAt = draftOrder.findIndex((step) => step.id === "upload")
  if (
    sumsStep.if !== undefined || (sumsStep.run ?? "").trim() !== sumsRun || checkedAt === -1 || sumsAt <= checkedAt
    || uploadAt <= sumsAt
  ) {
    found.push("6: draft does not give the SHA256SUMS it uploads, once it has checked what list gave")
  }
  const listOrder = jobs.list?.steps ?? []
  const listPlacedAt = ["macOS", "Windows"].map((system) =>
    listOrder.findIndex((step) => step.name === `Put the signed ${system} archive in place`)
  )
  const listWrittenAt = listOrder.findIndex((step) =>
    (step.run ?? "").includes("packages/engine/scripts/write-release-list.ts")
  )
  const handedAt = listOrder.findIndex((step) => step.id === "manifest")
  if (listPlacedAt.some((at) => at === -1 || listWrittenAt <= at) || handedAt <= listWrittenAt) {
    found.push(
      "6: list does not write the list once the signed macOS and Windows archives are in place, and before the hand-off"
    )
  }
  for (const [name, job] of Object.entries(jobs)) {
    if ((job.steps ?? []).some((step) => (step.run ?? "").includes("release-files.sh"))) {
      found.push(`6: ${name} runs release-files.sh itself, not through gather-release.sh`)
    }
  }
  if (!runs.includes("packages/engine/scripts/write-release-list.ts")) {
    found.push("6: the list is not written by its tool")
  }
  if (!runs.includes("--out \"$RUNNER_TEMP/release/release-list.unsigned.json\"")) {
    found.push("6: the list is not written among the release's files as its unsigned text")
  }
  const upload = (jobs.draft?.steps ?? []).filter((step) => (step.run ?? "").includes("infra/release/upload-draft.sh"))
  if (
    upload.length !== 1
    || !upload[0].run.includes(
      "\"$RUNNER_TEMP/handed/notes.md\" \"$RUNNER_TEMP/handed/release\"/* >\"$RUNNER_TEMP/draft\"\n"
    )
  ) {
    found.push("6: not every gathered file is uploaded")
  }
  const earlier = (jobs.list?.steps ?? []).find((step) => step.id === "earlier") ?? {}
  if (
    upload.length !== 1 || !upload[0].run.includes("\"$TAG\" \"$GITHUB_SHA\" \"$EARLIER\" \\\n")
    || upload[0].env?.EARLIER !== "${{ needs.list.outputs.earlier }}"
    || jobs.list?.outputs?.earlier !== "${{ steps.earlier.outputs.earlier }}"
    || !(earlier.run ?? "").includes(
      "earlier-list.sh \"$GITHUB_REPOSITORY\" \"$RUNNER_TEMP/earlier-list.json\" >\"$RUNNER_TEMP/earlier\"\n"
        + "echo \"earlier=$(<\"$RUNNER_TEMP/earlier\")\" >>\"$GITHUB_OUTPUT\""
    )
  ) {
    found.push("6: the upload is not given the run's commit and the release the list was written on")
  }

  // 8. The signing job.
  const sign = jobs.sign ?? {}
  const signSteps = sign.steps ?? []
  if (!hosted(sign)) found.push("8: sign runs on another runner than one GitHub hosts")
  if (sign.needs !== "draft" || sign.if !== signCondition) {
    found.push("8: sign does not wait for draft, or does not run once draft passed, macos skipped or not")
  }
  const signUses = signSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (
    JSON.stringify(signUses)
      !== JSON.stringify(["actions/checkout", "actions/download-artifact", "actions/upload-artifact"])
  ) {
    found.push(`8: sign uses other actions than checkout and the artifacts': ${signUses.join(", ")}`)
  }
  const signCheckout = signSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (
    signCheckout["sparse-checkout"] !== "infra/release/sign-list.mjs"
    || signCheckout["sparse-checkout-cone-mode"] !== false || signCheckout["persist-credentials"] !== false
  ) {
    found.push("8: sign checks out more than sign-list.mjs, or keeps the token in Git's settings")
  }
  // What sign runs, in order: the check, then one signing step for each condition.
  const signRuns = signSteps.filter((step) => step.run !== undefined)
  if (
    JSON.stringify(signRuns.map((step) => step.run.trim())) !== JSON.stringify([checkRun, signRun, throwawayRun])
    || signRuns[0].env?.SHA256 !== "${{ needs.draft.outputs.list }}" || "if" in signRuns[0]
  ) {
    found.push(
      "8: sign runs more than sign-list.mjs, or signs a text it has not checked against the SHA-256 draft gave"
    )
  }
  for (const [name, job] of Object.entries(jobs)) {
    if ("continue-on-error" in job || (job.steps ?? []).some((step) => "continue-on-error" in step)) {
      found.push(`8: ${name} goes on past a failure`)
    }
  }
  const throwaway = signRuns.find((step) => step.run.trim() === throwawayRun) ?? {}
  if (throwaway.if !== isPrivate || JSON.stringify(throwaway).includes("secrets.")) {
    found.push("8: sign does not sign with a throwaway key alone while the repository is private")
  }

  // 9. The list's hand-off.
  const draft = jobs.draft ?? {}
  const draftSteps = draft.steps ?? []
  const listText = artifact(draft, "upload", "release-list-text")
  if (
    listText.length !== 1 || listText[0].with.path !== "${{ runner.temp }}/handed/release/release-list.unsigned.json"
    || draft.outputs?.list !== "${{ steps.list.outputs.sha256 }}"
    || !(draftSteps.find((step) => step.id === "list")?.run ?? "").includes(
      "sha256sum \"$RUNNER_TEMP/handed/release/release-list.unsigned.json\""
    )
  ) {
    found.push("9: draft does not give the list's text and its SHA-256 to sign")
  }
  if (
    draft.outputs?.draft !== "${{ steps.upload.outputs.draft }}"
    || !(draftSteps.find((step) => step.id === "upload")?.run ?? "").includes(
      "\necho \"draft=$(<\"$RUNNER_TEMP/draft\")\" >>\"$GITHUB_OUTPUT\""
    )
  ) {
    found.push("9: draft does not give the id of the draft it made")
  }
  if (
    artifact(sign, "download", "release-list-text").length !== 1
    || artifact(sign, "upload", "release-list-signed").length !== 1
  ) {
    found.push("9: sign does not take the text and give the signed list as the run's artifacts")
  }
  const uploadList = jobs["upload-list"] ?? {}
  const uploadRun = (uploadList.steps ?? []).filter((step) => (step.run ?? "").includes("upload-signed-list.sh"))
  if (
    !hosted(uploadList) || JSON.stringify(uploadList.needs) !== JSON.stringify(["draft", "sign"])
    || uploadList.if !== uploadListCondition
    || artifact(uploadList, "download", "release-list-signed").length !== 1 || uploadRun.length !== 1
    || uploadRun[0].env?.SHA256 !== "${{ needs.draft.outputs.list }}"
    || uploadRun[0].env?.DRAFT !== "${{ needs.draft.outputs.draft }}"
    || !uploadRun[0].run.includes("\"$TAG\" \"$GITHUB_SHA\" \"$DRAFT\" \"$SHA256\"")
  ) {
    found.push("9: upload-list does not give draft's draft the signed list, checked against the SHA-256 draft gave")
  }

  // 11. The macOS job.
  const macos = jobs.macos ?? {}
  const macosSteps = macos.steps ?? []
  if (!hosted(macos, "macos")) found.push("11: macos runs on another runner than a macOS one GitHub hosts")
  // check-draft.sh lets the job of this name alone be skipped, when the draft holds no macOS archive.
  if (macos.name !== "the macOS app, signed") found.push("11: macos is not named as check-draft.sh reads it")
  if (macos.needs !== "files" || macos.if !== hasMacos) {
    found.push("11: macos runs other than after files, when files names a macOS archive")
  }
  const macosUses = macosSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (
    JSON.stringify(macosUses) !== JSON.stringify([
      "actions/checkout",
      "actions/setup-python",
      "actions/download-artifact",
      "actions/upload-artifact",
      "actions/upload-artifact"
    ])
  ) {
    found.push(`11: macos uses other actions than checkout, setup-python and the artifacts': ${macosUses.join(", ")}`)
  }
  const python = macosSteps.find((step) => step.uses?.startsWith("actions/setup-python@"))?.with ?? {}
  if (JSON.stringify(python) !== JSON.stringify({ "python-version": "3.13" })) {
    found.push("11: macos does not set up Python 3.13, which Chromium's signing scripts need at 3.11 or later")
  }
  const macosCheckout = macosSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (
    macosCheckout["sparse-checkout"]
      !== "infra/release/sign-mac.sh\ninfra/release/sign-mac-app.py\ninfra/release/mac-entitlements.txt\n"
        + "infra/release/mac-signing-scripts.txt\ninfra/release/mac-rehearsal-entitlements.plist\n"
    || macosCheckout["sparse-checkout-cone-mode"] !== false || macosCheckout["persist-credentials"] !== false
  ) {
    found.push(
      "11: macos checks out more than the signing scripts and their record, or keeps the token in Git's settings"
    )
  }
  // What macos runs, in order: the check and unpacking, one signing step for each condition, the hand-off.
  const macosRuns = macosSteps.filter((step) => step.run !== undefined)
  const [unpack, signs, adHoc, give] = macosRuns
  if (
    macosRuns.length !== 4 || "if" in unpack || "if" in give
    || !unpack.run.includes("| shasum --algorithm 256 --check --strict\n")
    || unpack.run.trim().split("\n").at(-1) !==
      "tar -xJf \"$RUNNER_TEMP/unsigned-archive/$NAME\" -C \"$RUNNER_TEMP/unsigned\""
    || signs.run.trim() !== developerIdRun || signs.if !== isPublic
    || adHoc.run.trim() !== adHocRun || adHoc.if !== isPrivate || JSON.stringify(adHoc).includes("secrets.")
  ) {
    found.push(
      "11: macos signs other than once, an archive it has not checked, with the Developer ID only while public"
    )
  }
  const notarization = artifact(macos, "upload", "macos-notarization")
  if (
    notarization.length !== 1 || notarization[0].if !== `\${{ always() && ${isPublic} }}`
    || notarization[0].with.path !== "${{ runner.temp }}/signed/notary-*.json"
    || macosSteps.indexOf(notarization[0]) !== macosSteps.indexOf(adHoc) + 1
  ) {
    found.push("11: macos does not keep Apple's answer and log whatever the answer, after a cancel too")
  }

  // 12. The macOS archive's hand-off.
  const files = jobs.files ?? {}
  const unsigned = artifact(files, "upload", "macos-unsigned")
  const named = fileSteps.find((step) => step.id === "macos")?.run ?? ""
  if (
    unsigned.length !== 1 || unsigned[0].if !== "steps.macos.outputs.name != ''"
    || unsigned[0].with.path !== "${{ runner.temp }}/release/${{ steps.macos.outputs.name }}"
    || files.outputs?.macos !== "${{ steps.macos.outputs.name }}"
    || files.outputs?.["macos-sha256"] !== "${{ steps.macos.outputs.sha256 }}"
    || !named.includes("archives=(\"$RUNNER_TEMP\"/release/xrio-browser-*-darwin-*.tar.xz)\n")
    || !named.includes(
      "\n  sum=$(sha256sum \"${archives[0]}\")\n  echo \"name=${archives[0]##*/}\" >>\"$GITHUB_OUTPUT\"\n"
    )
    || !named.includes("\n  echo \"sha256=${sum%% *}\" >>\"$GITHUB_OUTPUT\"\n")
  ) {
    found.push("12: files does not give macos the macOS archive it gathered, its name and its SHA-256")
  }
  if (
    artifact(macos, "download", "macos-unsigned").length !== 1
    || unpack?.env?.NAME !== "${{ needs.files.outputs.macos }}"
    || unpack?.env?.SHA256 !== "${{ needs.files.outputs.macos-sha256 }}"
    || artifact(macos, "upload", "macos-signed").length !== 1 ||
    macos.outputs?.sha256 !== "${{ steps.give.outputs.sha256 }}"
    || give?.id !== "give" || !give.run.includes("\necho \"sha256=${sum%% *}\" >>\"$GITHUB_OUTPUT\"")
  ) {
    found.push("12: macos does not take the archive files gave, or give list the signed app and its SHA-256")
  }
  const list = jobs.list ?? {}
  const listSteps = list.steps ?? []
  const gather = listSteps.find((step) => step.id === "gather") ?? {}
  if (
    JSON.stringify(list.needs) !== JSON.stringify(["files", "macos", "windows"]) || list.if !== listCondition
    || gather.env?.GATHERED !== "${{ needs.files.outputs.sums }}"
    || !(gather.run ?? "").includes("\n[[ $(<\"$RUNNER_TEMP/release/SHA256SUMS\") == \"$GATHERED\" ]] || {\n")
  ) {
    found.push(
      "12: list does not wait for files, macos and windows, or hands on archives other than those files gathered"
    )
  }
  const taken = artifact(list, "download", "macos-signed")
  const checked = listSteps.find((step) => (step.run ?? "").includes("macos-signed.tar\" | sha256sum --check --strict"))
  const placed = listSteps.find((step) => step.name === "Put the signed macOS archive in place")
  const placeRun = "bash infra/release/place-signed.sh \"$RUNNER_TEMP/release\" \"$MACOS\" \\\n"
    + "  \"$RUNNER_TEMP/macos-signed/macos-signed.tar\""
  const order = [gather, taken[0], checked, placed].map((step) => listSteps.indexOf(step))
  if (
    taken.length !== 1 || [taken[0], checked, placed].some((step) => step?.if !== hasMacos)
    || checked.env?.SHA256 !== "${{ needs.macos.outputs.sha256 }}"
    || (placed?.run ?? "").trim() !== placeRun || placed.env?.MACOS !== "${{ needs.files.outputs.macos }}"
    || order.some((index, at) => index === -1 || (at > 0 && index <= order[at - 1]))
  ) {
    found.push("12: list puts a macOS archive in place other than from the signed app macos gave, checked")
  }

  // 13. The macOS artifacts deleted.
  const remove = jobs["remove-artifacts"] ?? {}
  const removeSteps = remove.steps ?? []
  if (
    !hosted(remove)
    || JSON.stringify(remove.needs) !== JSON.stringify(["files", "macos", "windows", "list", "draft", "windows-verify"])
    || remove.if !== "always()"
  ) {
    found.push(
      "13: remove-artifacts runs other than on a runner GitHub hosts, after files, macos, windows, list, draft and "
        + "windows-verify, whatever they did"
    )
  }
  if (
    removeSteps.length !== 2 || !scriptCheckedOut(removeSteps[0]) || !runsScript(removeSteps[1])
    || "if" in removeSteps[1]
  ) {
    found.push("13: remove-artifacts runs other than remove-artifacts.sh, checked out alone, by one step")
  }
  // What the script does, against the stand-in gh.
  for (const { fake, deleted, status, attempts = {} } of deletions) {
    const ran = deletionRun(script, fake)
    const tried = Object.entries(attempts).every(([id, count]) =>
      ran.calls.filter((call) => call === id).length === count
    )
    if (ran.deleted !== deleted || ran.status !== status || !tried) {
      found.push(
        `13: remove-artifacts, with the stand-in's ${JSON.stringify(fake)}, deleted ${
          ran.deleted || "nothing"
        } and ended ${ran.status}, `
          + `not ${deleted} and ${status}`
      )
    }
  }

  // 14. The hand-off from list to draft.
  if (JSON.stringify(list["runs-on"]) !== JSON.stringify(ourRunner)) {
    found.push("14: list runs on another runner than our own, which mounts the release's folder")
  }
  const manifestStep = listSteps.find((step) => step.id === "manifest") ?? {}
  const handedFiles = artifact(list, "upload", "release-files")
  if (
    list.outputs?.manifest !== "${{ steps.manifest.outputs.sha256 }}" || handedFiles.length !== 1
    || handedFiles[0].with.path !== "${{ runner.temp }}/handed"
    || listSteps.indexOf(handedFiles[0]) !== listSteps.indexOf(manifestStep) + 1
  ) {
    found.push("14: list does not hand on the folder its manifest names, with the manifest's SHA-256 as output")
  }
  if (!hosted(draft) || draft.needs !== "list" || draft.if !== draftCondition) {
    found.push("14: draft runs other than on a runner GitHub hosts, after list, once list has passed")
  }
  const draftUses = draftSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (
    JSON.stringify(draftUses)
      !== JSON.stringify(["actions/checkout", "actions/download-artifact", "actions/upload-artifact"])
  ) {
    found.push(`14: draft uses other actions than checkout and the artifacts': ${draftUses.join(", ")}`)
  }
  const draftCheckout = draftSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (
    draftCheckout["sparse-checkout"] !== "infra/release/upload-draft.sh\ninfra/release/github-api.sh\n"
    || draftCheckout["sparse-checkout-cone-mode"] !== false || draftCheckout["persist-credentials"] !== false
  ) {
    found.push("14: draft checks out more than upload-draft.sh and github-api.sh, or keeps the token in Git's settings")
  }
  const handedTaken = artifact(draft, "download", "release-files")
  const handOffCheck = draftSteps.find((step) => step.name === handOffCheckName) ?? {}
  if (
    handedTaken.length !== 1 || handedTaken[0].with.path !== "${{ runner.temp }}/handed"
    || draftSteps.indexOf(handedTaken[0]) !== 1 || draftSteps.indexOf(handOffCheck) !== 2 || "if" in handOffCheck
    || handOffCheck.env?.SHA256 !== "${{ needs.list.outputs.manifest }}"
  ) {
    found.push("14: draft does not take release-files and check it, against list's SHA-256, before anything else")
  }
  const retried = draftSteps.filter((step) =>
    step.if === "failure() && steps.take.outcome == 'failure'" && /Re-run all jobs/u.test(step.run ?? "")
  )
  if (handedTaken[0]?.id !== "take" || retried.length !== 1) {
    found.push("14: draft does not say, when release-files cannot be taken, to run the release again whole")
  }
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith("actions/upload-artifact@") && step.with?.overwrite !== true) {
        found.push(`14: ${name} uploads ${step.with?.name} without overwrite, which a run again whole would refuse`)
      }
    }
  }
  found.push(...handOffProblems(manifestStep.run ?? "", handOffCheck.run ?? ""))

  // 15. The Windows job.
  const windows = jobs.windows ?? {}
  const windowsSteps = windows.steps ?? []
  if (windows["runs-on"] !== "windows-2025") {
    found.push("15: windows runs on another runner than a Windows one GitHub hosts")
  }
  // check-draft.sh lets the job of this name be skipped, when the draft holds no Windows archive.
  if (windows.name !== "the Windows files, signed") found.push("15: windows is not named as check-draft.sh reads it")
  if (windows.needs !== "files" || windows.if !== hasWindows) {
    found.push("15: windows runs other than after files, when files names a Windows archive")
  }
  if (windows.environment !== "windows-signing") found.push("15: windows is not in the environment windows-signing")
  for (const [name, job] of Object.entries(jobs)) {
    if (name !== "windows" && "environment" in job) found.push(`15: ${name} names an environment`)
  }
  if (JSON.stringify(windows.defaults) !== JSON.stringify({ run: { shell: windowsShell } })) {
    found.push("15: windows does not run Windows PowerShell with no profile and never waiting for input")
  }
  const windowsUses = windowsSteps.filter((step) => step.uses).map((step) => step.uses.split("@")[0])
  if (
    JSON.stringify(windowsUses)
      !== JSON.stringify(["actions/checkout", "actions/download-artifact", "actions/upload-artifact"])
  ) {
    found.push(`15: windows uses other actions than checkout and the artifacts': ${windowsUses.join(", ")}`)
  }
  const windowsCheckout = windowsSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with ?? {}
  if (
    JSON.stringify(windowsCheckout) !== JSON.stringify({
      "persist-credentials": false,
      "sparse-checkout": "infra/release/windows",
      "sparse-checkout-cone-mode": false
    })
  ) {
    found.push("15: windows checks out more than infra/release/windows, or keeps the token in Git's settings")
  }
  // What windows runs, in order, each with its condition and a time limit.
  const windowsRunSteps = windowsSteps.filter((step) => step.run !== undefined)
  const runsAsHeld = windowsRunSteps.length === windowsRuns.length
    && windowsRuns.every((held, at) => {
      const step = windowsRunSteps[at]
      const run = step.run.trim()
      return (held.is === undefined ? run.startsWith(held.starts) : run === held.is) && step.if === held.if
    })
  if (!runsAsHeld) {
    found.push(`15: windows runs other than ${windowsRuns.map((held) => held.name).join(", ")}, in this order`)
  }
  for (const step of windowsSteps) {
    if (!(Number.isInteger(step["timeout-minutes"]) && step["timeout-minutes"] > 0)) {
      found.push(`15: windows's step "${step.name ?? step.run ?? step.uses}" has no time limit`)
    }
  }
  if (!(Number.isInteger(windows["timeout-minutes"]) && windows["timeout-minutes"] > 0)) {
    found.push("15: windows has no time limit")
  }
  const installStep = windowsRunSteps.find((step) => step.run.trim() === windowsRuns[2].is)
  if (installStep?.["timeout-minutes"] !== 15) {
    found.push("15: install-client.ps1's step has another limit than 15 minutes")
  }
  // The runner's own steps, its set-up and the actions' posts, have no limit of their own.
  const runnerMinutes = 5
  const stepLimits = windowsSteps.reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0)
  if (stepLimits + runnerMinutes > windows["timeout-minutes"]) {
    found.push(
      `15: windows's steps' limits come to ${stepLimits} minutes, which with ${runnerMinutes} for the runner `
        + `pass the job's ${windows["timeout-minutes"]}`
    )
  }

  // 20. No signing unless the repository is public.
  const signInAt = windowsSteps.findIndex((step) => (step.run ?? "").trim() === "infra/release/windows/sign-in.ps1")
  if (
    !windowsSteps[0]?.uses?.startsWith("actions/checkout@") || !isGate(windowsSteps[1])
    || signInAt < 1 || !isGate(windowsSteps[signInAt - 1]) || "continue-on-error" in windows
  ) {
    found.push(
      "20: windows does not run check-public.ps1, as it alone, at its first step after the checkout and right before "
        + "the sign-in"
    )
  }

  // 17. The Windows files' hand-off.
  const takeStep = fileSteps.find((step) => step.id === "windows") ?? {}
  const takeRun = takeStep.run ?? ""
  const unsignedFiles = artifact(files, "upload", "windows-unsigned")
  if (
    files.outputs?.windows !== "${{ steps.windows.outputs.name }}"
    || files.outputs?.["windows-manifest"] !== "${{ steps.windows.outputs.manifest }}"
    || "if" in takeStep || fileSteps.indexOf(takeStep) <= fileSteps.indexOf(gatherStep)
    || !takeRun.includes("archives=(\"$RUNNER_TEMP\"/release/xrio-browser-*-win32-*.tar.xz)\n")
    || !takeRun.includes(
      "python3 -I infra/release/take-windows-files.py \"${archives[0]}\" infra/release/windows/signed-files.txt \\\n"
        + "    \"$RUNNER_TEMP/windows-unsigned\"\n"
    )
    || unsignedFiles.length !== 1 || unsignedFiles[0].if !== "steps.windows.outputs.name != ''"
    || unsignedFiles[0].with.path !== "${{ runner.temp }}/windows-unsigned"
    || fileSteps.indexOf(unsignedFiles[0]) !== fileSteps.indexOf(takeStep) + 1
  ) {
    found.push("17: files does not give windows the listed files of the Windows archive, by its name and manifest")
  }
  found.push(...windowsTakeProblems(takeRun))
  const takenFiles = artifact(windows, "download", "windows-unsigned")
  const manifestCheck = windowsRunSteps[1] ?? {}
  if (
    takenFiles.length !== 1 || takenFiles[0].with.path !== "${{ runner.temp }}/unsigned"
    || windowsSteps.indexOf(takenFiles[0]) !== 2 || windowsSteps.indexOf(manifestCheck) !== 3
    || manifestCheck.env?.SHA256 !== "${{ needs.files.outputs.windows-manifest }}"
    || !(manifestCheck.run ?? "").includes(
      "$sum = (Get-FileHash -Algorithm SHA256 -LiteralPath \"$env:RUNNER_TEMP\\unsigned\\manifest.txt\").Hash.ToLowerInvariant()\n"
        + "if ($sum -cne $env:SHA256) { throw"
    )
  ) {
    found.push("17: windows does not take windows-unsigned and check its manifest, against files' SHA-256, first")
  }
  const windowsGive = windowsRunSteps.at(-1) ?? {}
  const signedFilesGiven = artifact(windows, "upload", "windows-signed")
  if (
    windowsGive.id !== "give" || windows.outputs?.sha256 !== "${{ steps.give.outputs.sha256 }}"
    || !(windowsGive.run ?? "").includes(
      "-cf \"$env:RUNNER_TEMP\\windows-signed.tar\" -C \"$env:RUNNER_TEMP\\unsigned\\files\" .\n"
    )
    || !(windowsGive.run ?? "").includes(
      "(Get-FileHash -Algorithm SHA256 -LiteralPath \"$env:RUNNER_TEMP\\windows-signed.tar\").Hash.ToLowerInvariant()\n"
        + "[System.IO.File]::AppendAllText($env:GITHUB_OUTPUT, \"sha256=$sum`n\")"
    )
    || signedFilesGiven.length !== 1 || signedFilesGiven[0].with.path !== "${{ runner.temp }}/windows-signed.tar"
    || windowsSteps.indexOf(signedFilesGiven[0]) !== windowsSteps.indexOf(windowsGive) + 1
  ) {
    found.push("17: windows does not give list the files it signed as windows-signed, with its SHA-256")
  }
  const signedTaken = artifact(list, "download", "windows-signed")
  const signedChecked = listSteps.find((step) =>
    (step.run ?? "").trim().endsWith(
      "\necho \"$SHA256  $RUNNER_TEMP/windows-signed/windows-signed.tar\" | sha256sum --check --strict"
    )
  )
  const windowsPlaced = listSteps.find((step) => step.name === "Put the signed Windows archive in place")
  const windowsPlaceRun = "bash infra/release/place-signed.sh \"$RUNNER_TEMP/release\" \"$WINDOWS\" \\\n"
    + "  \"$RUNNER_TEMP/windows-signed/windows-signed.tar\""
  const windowsOrder = [gather, signedTaken[0], signedChecked, windowsPlaced].map((step) => listSteps.indexOf(step))
  if (
    signedTaken.length !== 1 || signedTaken[0].with.path !== "${{ runner.temp }}/windows-signed"
    || [signedTaken[0], signedChecked, windowsPlaced].some((step) => step?.if !== hasWindows)
    || JSON.stringify(signedChecked.env) !== JSON.stringify({ SHA256: "${{ needs.windows.outputs.sha256 }}" })
    || (windowsPlaced?.run ?? "").trim() !== windowsPlaceRun
    || JSON.stringify(windowsPlaced.env) !== JSON.stringify({ WINDOWS: "${{ needs.files.outputs.windows }}" })
    || windowsOrder.some((index, at) => index === -1 || (at > 0 && index <= windowsOrder[at - 1]))
  ) {
    found.push("17: list puts a Windows archive in place other than from the signed files windows gave, checked")
  }

  // 18. The wait for windows' approval, bounded.
  const approval = jobs["windows-approval"] ?? {}
  const approvalSteps = approval.steps ?? []
  if (!hosted(approval) || approval.needs !== "files" || approval.if !== hasWindows) {
    found.push(
      "18: windows-approval runs other than after files, when files names a Windows archive, on a runner GitHub hosts"
    )
  }
  const waited = approvalSteps.find((step) => step.run !== undefined) ?? {}
  if (
    approvalSteps.length !== 2 || !scriptCheckedOut(approvalSteps[0]) || approvalSteps[1] !== waited || "if" in waited
    || JSON.stringify(waited.env) !== JSON.stringify({ GITHUB_TOKEN: "${{ github.token }}" })
    || !(waited.run ?? "").startsWith("window=60\n")
  ) {
    found.push(
      "18: windows-approval runs other than one step after a checkout of remove-artifacts.sh alone, or names its "
        + "window other than first, as 60"
    )
  }
  found.push(...approvalProblems(waited.run ?? "", script, approval["timeout-minutes"]))
  // A windows approved after the deletion fails at the download and signs nothing.
  const download = takenFiles[0] ?? {}
  const afterDownload = windowsSteps.slice(windowsSteps.indexOf(download) + 1)
  const signsOrGives = afterDownload.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@") || /sign-in\.ps1|sign-files\.ps1|tar\.exe/u.test(step.run ?? "")
  )
  if (
    windowsSteps.indexOf(download) !== 2 || "if" in download
    || JSON.stringify(Object.keys(download.with ?? {})) !== JSON.stringify(["name", "path"])
    || signsOrGives.length !== 4 || signsOrGives.some((step) => "if" in step)
  ) {
    found.push(
      "18: windows takes windows-unsigned other than by its name, first, with no condition, or signs or gives "
        + "files on after a step before failed"
    )
  }

  // 19. The Windows archive checked on Windows, before anything is installed.
  const verify = jobs["windows-verify"] ?? {}
  const verifyJobSteps = verify.steps ?? []
  if (verify.name !== "the Windows archive, verified on Windows") {
    found.push("19: windows-verify is not named as check-draft.sh reads it")
  }
  if (verify["runs-on"] !== "windows-2025") {
    found.push("19: windows-verify runs on another runner than a Windows one GitHub hosts")
  }
  if (JSON.stringify(verify.needs) !== JSON.stringify(["files", "draft", "sign"]) || verify.if !== verifyCondition) {
    found.push("19: windows-verify runs other than after files, draft and sign, when files names a Windows archive")
  }
  if (!(Number.isInteger(verify["timeout-minutes"]) && verify["timeout-minutes"] > 0)) {
    found.push("19: windows-verify has no time limit")
  }
  const asHeld = verifyJobSteps.length === verifySteps.length
    && verifySteps.every((held, at) => stepIs(verifyJobSteps[at], held))
  if (!asHeld) {
    found.push(`19: windows-verify runs other than ${verifySteps.map((held) => held.name).join(", ")}, in this order`)
  }
  const lastCheck = verifyJobSteps.findLastIndex((step) => (step.run ?? "").includes("verify-archive.ps1"))
  const firstInstall = verifyJobSteps.findIndex(installs)
  if (lastCheck === -1 || (firstInstall !== -1 && firstInstall < lastCheck)) {
    found.push("19: windows-verify installs something or runs Node before verify-archive.ps1 has checked the archive")
  }
  for (const step of verifyJobSteps) {
    if (step.run !== undefined && !(Number.isInteger(step["timeout-minutes"]) && step["timeout-minutes"] > 0)) {
      if (step.run.trim() !== "git config --global core.autocrlf false" && step.if !== isPrivate) {
        found.push(`19: windows-verify's step "${step.name ?? step.run}" has no time limit`)
      }
    }
  }
  return found
}

// 10. What a workflow other than release.yml must not hold, each in any
// letter case, read in its text and in every key and string YAML reads in
// it, so that a quote or an escape hides nothing: the key's name, and every
// secret read at once.
const keyForms = [
  ...["RELEASE_LIST_SIGNING_KEY", ...macosSecrets, ...windowsSecrets].map((name) => [
    new RegExp(name, "iu"),
    `names ${name}`
  ]),
  // As a whole name: windows-signing-test.yml's name holds it as a part.
  [/(?<![\w-])windows-signing(?![\w-])/iu, "names the environment windows-signing"],
  [/toJSON\s*\(\s*secrets\s*\)/iu, "reads every secret with toJSON(secrets)"]
]
// Whether a job of the parsed <workflow> passes every secret on, by a key
// and a value each read in any letter case.
const inheritsSecrets = (workflow) =>
  Object.values(workflow?.jobs ?? {}).some((job) =>
    job !== null && typeof job === "object"
    && Object.entries(job).some(([key, value]) =>
      key.trim().toLowerCase() === "secrets" && typeof value === "string" && value.trim().toLowerCase() === "inherit"
    )
  )
const otherProblems = (name, text) => {
  let workflow
  try {
    workflow = parse(text)
  } catch {
    return [`10: ${name} cannot be read as YAML`]
  }
  const read = [text, ...stringsOf(workflow)].join("\n")
  const found = keyForms.flatMap(([form, what]) => form.test(read) ? [`10: ${name} ${what}`] : [])
  const inherits = /secrets\s*:\s*inherit/iu.test(text) || inheritsSecrets(workflow)
  return inherits ? [...found, `10: ${name} passes every secret on with secrets: inherit`] : found
}
const folder = dirname(path)
const others = readdirSync(folder).filter((name) => /\.ya?ml$/u.test(name) && name !== "release.yml")

// Each edit, as the rule it must break, the text it replaces and its
// replacement, each replacing the first place its text is found.
const attestPin = source.match(/actions\/attest@[0-9a-f]{40}/u)?.[0] ?? "actions/attest@"
const edits = [
  ["1", "on:\n  push:", "on:\n  pull_request:\n  push:"],
  ["1", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+\"\n", "      - \"browser-*\"\n"],
  [
    "1",
    "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9]+\"",
    "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9a-z]+\""
  ],
  ["1", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9]+\"", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-\""],
  ["1", "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+\"\n", "      - \"browser-[0-9]+.[0-9]+.[0-9]+\"\n"],
  ["7", "  group: release\n", "  group: release-${{ github.ref }}\n"],
  ["7", "  cancel-in-progress: false", "  cancel-in-progress: true"],
  ["1", "    tags:\n", `    tags:\n      - "${retiredBrowserPattern}"\n`],
  ["1", "    tags:", "    branches: [main]\n    tags:"],
  ["6", `        if: ${isPublic}\n`, `        if: ${isPrivate}\n`],
  ["6", `        if: ${isPublic}\n`, ""],
  ["6", `          fetch-depth: ${ancestryDepth}\n`, "          fetch-depth: 1\n"],
  ["6", "        id: gather\n", "        id: gather\n        if: always()\n"],
  ["2", "permissions: {}", "permissions:\n  contents: read"],
  ["2", "      contents: write\n", "      contents: write\n      packages: write\n"],
  ["2", "      contents: write\n", "      contents: write\n      id-token: write\n"],
  ["2", "      attestations: write\n", "      attestations: write\n      contents: write\n"],
  [
    "2",
    "      # To check out sign-list.mjs while the repository is private.\n      contents: read",
    "      contents: write"
  ],
  [
    "2",
    "      # To upload the signed list to the draft release.\n      contents: write",
    "      contents: write\n      id-token: write"
  ],
  ["3", `    needs: draft\n    if: ${attestCondition}`, "    needs: draft\n    if: always()"],
  ["3", `    needs: draft\n    if: ${attestCondition}`, `    needs: draft\n    if: ${isPublic}`],
  ["3", " && needs.draft.result == 'success' && github.event", " && github.event"],
  ["8", `    needs: draft\n    if: ${signCondition}\n`, "    needs: draft\n"],
  ["8", `    needs: draft\n    if: ${signCondition}\n`, "    needs: draft\n    if: ${{ always() }}\n"],
  ["9", `    if: ${uploadListCondition}\n`, ""],
  ["9", " && needs.sign.result == 'success' }}", " }}"],
  ["3", "    name: an attestation of each archive\n    needs: draft\n", "    name: an attestation of each archive\n"],
  [
    "3",
    "      - name: Write SHA256SUMS",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\n      - name: Write SHA256SUMS"
  ],
  ["3", ">\"$RUNNER_TEMP/SHA256SUMS\"", ">\"$RUNNER_TEMP/SHA256SUMS\" && bash infra/x.sh"],
  [
    "3",
    `      - name: Say why no attestation is made\n        if: ${isPrivate}\n`,
    "      - name: Say why no attestation is made\n"
  ],
  ["4", attestPin, "actions/attest@v4"],
  [
    "5",
    "          SUMS: ${{ needs.draft.outputs.sums }}",
    "          SUMS: ${{ needs.files.outputs.sums }}\n          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}"
  ],
  [
    "5",
    "        if: github.event.repository.visibility == 'public'\n        env:\n          RELEASE_LIST_SIGNING_KEY",
    "        env:\n          RELEASE_LIST_SIGNING_KEY"
  ],
  [
    "5",
    "      - name: Sign the list with a throwaway key, in a rehearsal\n",
    "      - name: Sign the list with a throwaway key, in a rehearsal\n        env:\n          RELEASE_LIST_SIGNING_KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}\n"
  ],
  [
    "5",
    "          TAG: ${{ github.ref_name }}\n        run: |\n          bash infra/release/upload-signed-list.sh",
    "          TAG: ${{ github.ref_name }}\n          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}\n        run: |\n          bash infra/release/upload-signed-list.sh"
  ],
  ["5", "  sign:\n", "  sign:\n    env:\n      OTHER: ${{ secrets.OTHER }}\n"],
  ["5", "          SUMS: ${{ needs.draft.outputs.sums }}", "          SUMS: ${{ toJSON(secrets) }}"],
  ["5", "          SUMS: ${{ needs.draft.outputs.sums }}", "          SUMS: \"${{ toJSON(\\x73ecrets) }}\""],
  [
    "5",
    "          SUMS: ${{ needs.draft.outputs.sums }}",
    "          SUMS: ${{ Secrets['RELEASE_LIST_SIGNING_KEY'] }}"
  ],
  [
    "5",
    "sign-list.mjs \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\"\n",
    "sign-list.mjs \"$RUNNER_TEMP/text/release-list.unsigned.json\" \"$RUNNER_TEMP/release-list.json\" && bash x.sh\n"
  ],
  [
    "5",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm install --frozen-lockfile\n        env:\n          GITHUB_TOKEN: ${{ github.token }}"
  ],
  ["5", "  files:\n", "  files:\n    env:\n      GITHUB_TOKEN: ${{ github.token }}\n"],
  ["5", "bash infra/release/upload-draft.sh", "GITHUB_TOKEN=${{ github.token }} bash infra/release/upload-draft.sh"],
  ["6", "--out \"$RUNNER_TEMP/release/release-list.unsigned.json\"", "--out \"$RUNNER_TEMP/release/list.json\""],
  ["6", "\"$RUNNER_TEMP/handed/release\"/*", "\"$RUNNER_TEMP/handed/release\"/*.tar.xz"],
  [
    "6",
    "bash infra/release/gather-release.sh \"$TAG\" \"/opt/xrio/releases/$TAG\" \"$RUNNER_TEMP/release\" \\\n            \"$RUNNER_TEMP/notes.md\" \"$GITHUB_OUTPUT\" >/dev/null",
    "bash infra/release/release-files.sh . \"${TAG#browser-}\" \"/opt/xrio/releases/$TAG\" \"$RUNNER_TEMP/release\" \"$RUNNER_TEMP/notes.md\" >/dev/null"
  ],
  [
    "6",
    "\"$RUNNER_TEMP/notes.md\" \"$GITHUB_OUTPUT\" >\"$RUNNER_TEMP/build-arguments\"",
    "\"$RUNNER_TEMP/notes.md\" /dev/null >\"$RUNNER_TEMP/build-arguments\""
  ],
  ["6", "      sums: ${{ steps.gather.outputs.sums }}\n      macos:", "      macos:"],
  ["6", "\"$TAG\" \"$GITHUB_SHA\"", "\"$TAG\" \"$(git rev-parse HEAD)\""],
  ["6", "\"$TAG\" \"$GITHUB_SHA\" \"$EARLIER\" \\", "\"$TAG\" \"$GITHUB_SHA\" \"\" \\"],
  [
    "6",
    "          EARLIER: ${{ needs.list.outputs.earlier }}\n",
    "          EARLIER: ${{ needs.files.outputs.sums }}\n"
  ],
  ["6", "\n          echo \"earlier=$(<\"$RUNNER_TEMP/earlier\")\" >>\"$GITHUB_OUTPUT\"", ""],

  [
    "8",
    "    runs-on: ubuntu-24.04\n    timeout-minutes: 10\n    permissions:\n      # To check out sign-list.mjs",
    "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 10\n    permissions:\n      # To check out sign-list.mjs"
  ],
  [
    "8",
    "  sign:\n    name: the release list, signed\n    needs: draft\n",
    "  sign:\n    name: the release list, signed\n"
  ],
  ["8", "          sparse-checkout: infra/release/sign-list.mjs\n", "          sparse-checkout: infra/release\n"],
  [
    "8",
    "          sparse-checkout: infra/release/sign-list.mjs\n          sparse-checkout-cone-mode: false\n",
    "          sparse-checkout: infra/release/sign-list.mjs\n"
  ],
  [
    "8",
    "      - name: Check the list's text against the SHA-256 draft gave",
    "      - run: pnpm install --frozen-lockfile\n      - name: Check the list's text against the SHA-256 draft gave"
  ],
  [
    "8",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: release-list-text",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: release-list-text"
  ],
  [
    "8",
    "        if: github.event.repository.visibility != 'public'\n        run: node infra/release/sign-list.mjs --throwaway",
    "        run: node infra/release/sign-list.mjs --throwaway"
  ],
  ["8", "sign-list.mjs --throwaway", "sign-list.mjs"],
  [
    "8",
    "release-list.unsigned.json\" | sha256sum --check --strict",
    "release-list.unsigned.json\" | sha256sum --check --strict || true"
  ],
  ["9", "      list: ${{ steps.list.outputs.sha256 }}\n", ""],
  [
    "9",
    "          name: release-list-text\n          path: ${{ runner.temp }}/handed/release/release-list.unsigned.json",
    "          name: release-list-text\n          path: ${{ runner.temp }}/handed/release/SHA256SUMS"
  ],
  [
    "9",
    "          name: release-list-signed\n          path: ${{ runner.temp }}/release-list.json",
    "          name: release-list-other\n          path: ${{ runner.temp }}/release-list.json"
  ],
  ["9", "    needs: [draft, sign]\n", "    needs: files\n"],
  ["9", "\"$GITHUB_SHA\" \"$DRAFT\" \"$SHA256\"", "\"$GITHUB_SHA\" \"$DRAFT\" \"\""],
  ["9", "\"$GITHUB_SHA\" \"$DRAFT\" \"$SHA256\"", "\"$GITHUB_SHA\" \"\" \"$SHA256\""],
  ["9", "      draft: ${{ steps.upload.outputs.draft }}\n", ""],
  ["9", "          DRAFT: ${{ needs.draft.outputs.draft }}", "          DRAFT: ${{ needs.draft.outputs.list }}"],
  ["9", "\n          echo \"draft=$(<\"$RUNNER_TEMP/draft\")\" >>\"$GITHUB_OUTPUT\"", ""],
  [
    "8",
    "      - name: Check the list's text against the SHA-256 draft gave\n",
    "      - name: Check the list's text against the SHA-256 draft gave\n        continue-on-error: true\n"
  ],
  ["8", "  upload-list:\n", "  upload-list:\n    continue-on-error: true\n"],
  [
    "8",
    "      - name: Check the list's text against the SHA-256 draft gave\n",
    "      - name: Check the list's text against the SHA-256 draft gave\n        if: github.run_attempt == 0\n"
  ],
  [
    "9",
    "needs.sign.result == 'success' }}\n    runs-on: ubuntu-24.04",
    "needs.sign.result == 'success' }}\n    runs-on: [self-hosted, linux, x64, xrio-bench]"
  ],
  [
    "2",
    "      # To check out the tagged commit while the repository is private.\n      contents: read",
    "      contents: write"
  ],
  [
    "2",
    "      # To check out the signing scripts while the repository is private.\n      contents: read",
    "      contents: read\n      actions: write"
  ],
  [
    "5",
    "          NOTARY_API_ISSUER_ID: ${{ secrets.NOTARY_API_ISSUER_ID }}\n",
    "          NOTARY_API_ISSUER_ID: ${{ secrets.NOTARY_API_ISSUER_ID }}\n          RELEASE_LIST_SIGNING_KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}\n"
  ],
  ["5", "          NOTARY_API_KEY_ID: ${{ secrets.NOTARY_API_KEY_ID }}\n", ""],
  ["5", "          NOTARY_API_KEY: ${{ secrets.NOTARY_API_KEY }}\n", "          KEY: ${{ secrets.NOTARY_API_KEY }}\n"],
  [
    "5",
    "        if: github.event.repository.visibility == 'public'\n        env:\n          MACOS_CERTIFICATE_P12",
    "        env:\n          MACOS_CERTIFICATE_P12"
  ],
  [
    "5",
    "        run: bash infra/release/sign-mac.sh developer-id",
    "        run: bash infra/release/x.sh && bash infra/release/sign-mac.sh developer-id"
  ],
  [
    "5",
    "      - name: Sign the app ad hoc, in a rehearsal\n",
    "      - name: Sign the app ad hoc, in a rehearsal\n        env:\n          NOTARY_API_KEY: ${{ secrets.NOTARY_API_KEY }}\n"
  ],
  [
    "5",
    "          NAME: ${{ needs.files.outputs.macos }}\n",
    "          NAME: ${{ needs.files.outputs.macos }}\n          P12: ${{ secrets.MACOS_CERTIFICATE_P12 }}\n"
  ],
  ["5", "  macos:\n", "  macos:\n    env:\n      P12: ${{ secrets.MACOS_CERTIFICATE_P12 }}\n"],
  ["11", "    runs-on: macos-15\n", "    runs-on: [self-hosted, macOS, arm64]\n"],
  ["11", "    name: the macOS app, signed\n", "    name: the macOS app, notarized\n"],
  ["11", "    if: needs.files.outputs.macos != ''\n    runs-on: macos-15", "    runs-on: macos-15"],
  [
    "11",
    "            infra/release/mac-rehearsal-entitlements.plist\n          sparse-checkout-cone-mode: false\n",
    "            infra/release/mac-rehearsal-entitlements.plist\n            infra/release/test-sign-mac.sh\n          sparse-checkout-cone-mode: false\n"
  ],
  [
    "11",
    "          persist-credentials: false\n          sparse-checkout: |\n            infra/release/sign-mac.sh",
    "          sparse-checkout: |\n            infra/release/sign-mac.sh"
  ],
  [
    "11",
    "      - name: Check the archive against the SHA-256 files gave, and unpack it\n",
    "      - uses: actions/cache@a26af69be951a213d495a4c3e4e4022e16d87065\n      - name: Check the archive against the SHA-256 files gave, and unpack it\n"
  ],
  ["11", "          python-version: \"3.13\"\n", "          python-version: \"3.9\"\n"],
  ["11", "            infra/release/mac-signing-scripts.txt\n", ""],
  ["11", "            infra/release/mac-rehearsal-entitlements.plist\n", ""],
  ["2", "      # To delete the run's artifacts.\n      actions: write", "      actions: write\n      packages: read"],
  [
    "2",
    "      # To check out sign-list.mjs while the repository is private.\n      contents: read",
    "      contents: read\n      actions: write"
  ],
  [
    "5",
    "      - name: Delete the artifacts that hold the release's archives\n",
    "      - name: Delete the artifacts that hold the release's archives\n        if: always()\n      - name: Also\n        env:\n          GITHUB_TOKEN: ${{ github.token }}\n        run: echo\n      - name: Delete it\n"
  ],
  [
    "13",
    "    needs: [files, macos, windows, list, draft, windows-verify]\n    if: always()\n",
    "    needs: [files, macos, windows, list, draft, windows-verify]\n"
  ],
  [
    "13",
    "    needs: [files, macos, windows, list, draft, windows-verify]\n    if: always()\n",
    "    needs: [files, macos, list, draft, windows-verify]\n    if: always()\n"
  ],
  [
    "13",
    "        run: bash infra/release/remove-artifacts.sh\n",
    "        run: bash infra/release/remove-artifacts.sh || true\n"
  ],
  [
    "13",
    "          sparse-checkout: infra/release/remove-artifacts.sh\n          sparse-checkout-cone-mode: false\n      - name: Delete the artifacts that hold",
    "          sparse-checkout: infra/release\n          sparse-checkout-cone-mode: false\n      - name: Delete the artifacts that hold"
  ],
  [
    "14",
    "    needs: list\n    if: ${{ !cancelled() && needs.list.result == 'success' }}\n    runs-on: ubuntu-24.04",
    "    needs: list\n    if: ${{ !cancelled() && needs.list.result == 'success' }}\n    runs-on: [self-hosted, linux, x64, xrio-bench]"
  ],
  [
    "14",
    "    needs: list\n    if: ${{ !cancelled() && needs.list.result == 'success' }}\n",
    "    needs: list\n    if: always()\n"
  ],
  ["14", "    needs: list\n", "    needs: [files, macos]\n"],
  ["14", "      manifest: ${{ steps.manifest.outputs.sha256 }}\n", ""],
  [
    "14",
    "          SHA256: ${{ needs.list.outputs.manifest }}\n",
    "          SHA256: ${{ needs.files.outputs.sums }}\n"
  ],
  ["14", "          sha256sum --check --strict manifest\n", ""],
  ["14", "          echo \"$SHA256  manifest\" | sha256sum --check --strict\n", ""],
  ["14", "          [[ $held == \"$named\" ]] || {", "          [[ -n $held ]] || {"],
  ["14", "          cp \"$RUNNER_TEMP/notes.md\" \"$handed/\"\n", ""],
  [
    "14",
    "          path: ${{ runner.temp }}/handed\n          if-no-files-found",
    "          path: ${{ runner.temp }}/handed/release\n          if-no-files-found"
  ],
  [
    "14",
    "            infra/release/github-api.sh\n",
    "            infra/release/github-api.sh\n            infra/release\n"
  ],
  [
    "14",
    "          name: release-files\n          path: ${{ runner.temp }}/handed\n      # The manifest's",
    "          name: release-files\n          path: ${{ runner.temp }}/handed\n      - run: pnpm install --frozen-lockfile\n      # The manifest's"
  ],
  [
    "2",
    "      contents: read\n    outputs:\n      manifest:",
    "      contents: write\n    outputs:\n      manifest:"
  ],
  [
    "13",
    "    if: always()\n    runs-on: ubuntu-24.04",
    "    if: always()\n    runs-on: [self-hosted, linux, x64, xrio-bench]"
  ],
  [
    "14",
    "        if: failure() && steps.take.outcome == 'failure'\n",
    "        if: failure()\n"
  ],
  ["14", "      - id: take\n        uses: actions/download-artifact", "      - uses: actions/download-artifact"],
  [
    "14",
    "          name: release-list-text\n          path: ${{ runner.temp }}/handed/release/release-list.unsigned.json\n          if-no-files-found: error\n          retention-days: 1\n          overwrite: true\n",
    "          name: release-list-text\n          path: ${{ runner.temp }}/handed/release/release-list.unsigned.json\n          if-no-files-found: error\n          retention-days: 1\n"
  ],
  [
    "14",
    "          name: release-list-signed\n          path: ${{ runner.temp }}/release-list.json\n          if-no-files-found: error\n          retention-days: 1\n          overwrite: true\n",
    "          name: release-list-signed\n          path: ${{ runner.temp }}/release-list.json\n          if-no-files-found: error\n          retention-days: 1\n          overwrite: false\n"
  ],
  [
    "14",
    "          echo \"$SHA256  manifest\" | sha256sum --check --strict\n",
    "          echo \"$SHA256  manifest\" | sha256sum --check --strict\n          sha256sum --check --strict manifest\n"
  ],
  [
    "13",
    "    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n          sparse-checkout: infra/release/remove-artifacts.sh\n          sparse-checkout-cone-mode: false\n      - name: Delete the artifacts that hold",
    "    steps:\n      - name: Delete the artifacts that hold"
  ],
  ["11", "| shasum --algorithm 256 --check --strict\n", "| shasum --algorithm 256 --check --strict || true\n"],
  [
    "11",
    "      - name: Sign the app ad hoc, in a rehearsal\n        if: github.event.repository.visibility != 'public'\n",
    "      - name: Sign the app ad hoc, in a rehearsal\n"
  ],
  [
    "11",
    "        run: bash infra/release/sign-mac.sh ad-hoc",
    "        run: bash infra/release/sign-mac.sh developer-id"
  ],
  [
    "8",
    "      - name: Sign the app ad hoc, in a rehearsal\n",
    "      - name: Sign the app ad hoc, in a rehearsal\n        continue-on-error: true\n"
  ],
  [
    "11",
    "        if: ${{ always() && github.event.repository.visibility == 'public' }}\n",
    "        if: github.event.repository.visibility == 'public'\n"
  ],
  [
    "11",
    "        if: ${{ always() && github.event.repository.visibility == 'public' }}\n",
    "        if: ${{ !cancelled() && github.event.repository.visibility == 'public' }}\n"
  ],
  [
    "11",
    "          path: ${{ runner.temp }}/signed/notary-*.json\n",
    "          path: ${{ runner.temp }}/signed/notary-log.json\n"
  ],
  [
    "12",
    "            echo \"sha256=${sum%% *}\" >>\"$GITHUB_OUTPUT\"\n          fi",
    "            echo \"sha256=0000\" >>\"$GITHUB_OUTPUT\"\n          fi"
  ],
  [
    "12",
    "          archives=(\"$RUNNER_TEMP\"/release/xrio-browser-*-darwin-*.tar.xz)\n",
    "          archives=(/opt/xrio/releases/\"$GITHUB_REF_NAME\"/xrio-browser-*-darwin-*.tar.xz)\n"
  ],
  [
    "12",
    "          path: ${{ runner.temp }}/release/${{ steps.macos.outputs.name }}\n",
    "          path: ${{ runner.temp }}/release/*.tar.xz\n"
  ],
  ["12", "      macos-sha256: ${{ steps.macos.outputs.sha256 }}\n", ""],
  [
    "12",
    "          SHA256: ${{ needs.files.outputs.macos-sha256 }}\n",
    "          SHA256: ${{ needs.files.outputs.sums }}\n"
  ],
  ["12", "      sha256: ${{ steps.give.outputs.sha256 }}\n", ""],
  ["12", "    needs: [files, macos, windows]\n", "    needs: [files, windows]\n"],
  ["12", "    if: ${{ !cancelled() && needs.files.result == 'success' && (", "    if: ${{ !cancelled() && ("],
  [
    "12",
    " || needs.macos.result == 'skipped') &&",
    " || needs.macos.result == 'skipped' || needs.macos.result == 'failure') &&"
  ],
  [
    "12",
    "          [[ $(<\"$RUNNER_TEMP/release/SHA256SUMS\") == \"$GATHERED\" ]] || {",
    "          [[ -n \"$GATHERED\" ]] || {"
  ],
  [
    "12",
    "      - name: Check the signed app against the SHA-256 macos gave\n        if: needs.files.outputs.macos != ''\n",
    "      - name: Check the signed app against the SHA-256 macos gave\n"
  ],
  [
    "12",
    "          SHA256: ${{ needs.macos.outputs.sha256 }}\n",
    "          SHA256: ${{ needs.files.outputs.macos-sha256 }}\n"
  ],
  [
    "12",
    "      - name: Put the signed macOS archive in place\n        if: needs.files.outputs.macos != ''\n",
    "      - name: Put the signed macOS archive in place\n        if: always()\n"
  ],
  [
    "12",
    "          bash infra/release/place-signed.sh \"$RUNNER_TEMP/release\" \"$MACOS\"",
    "          echo \"$MACOS\""
  ],
  ["12", "            \"$RUNNER_TEMP/macos-signed/macos-signed.tar\"\n", "            \"$RUNNER_TEMP/macos-signed\"\n"],
  [
    "12",
    "          MACOS: ${{ needs.files.outputs.macos }}\n        run: |\n          bash",
    "          MACOS: x.tar.xz\n        run: |\n          bash"
  ],
  ["6", "      sums: ${{ steps.sums.outputs.sums }}\n", "      sums: ${{ steps.gather.outputs.sums }}\n"],
  [
    "6",
    "      - name: Give the SHA-256s of the archives uploaded\n        id: sums\n",
    "      - name: Give the SHA-256s of the archives uploaded\n        if: needs.files.outputs.macos != ''\n        id: sums\n"
  ],
  ["6", "            cat \"$RUNNER_TEMP/handed/release/SHA256SUMS\"\n", "            echo \"$GATHERED\"\n"],
  ["2", "      # To check out the signing scripts.\n      contents: read", "      contents: write"],
  [
    "2",
    "      # To check out the signing scripts.\n      contents: read",
    "      contents: read\n      actions: write"
  ],
  ["5", "          WINDOWS_SIGNING_OTP_SECRET: ${{ secrets.WINDOWS_SIGNING_OTP_SECRET }}\n", ""],
  [
    "5",
    "          WINDOWS_SIGNING_LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n",
    "          LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"
  ],
  ["5", "  windows:\n", "  windows:\n    env:\n      WINDOWS_SIGNING_LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"],
  [
    "5",
    "        run: infra/release/windows/sign-in.ps1\n",
    "        run: infra/release/windows/sign-in.ps1; infra/x.ps1\n"
  ],
  [
    "5",
    "          SHA256: ${{ needs.files.outputs.windows-manifest }}\n",
    "          SHA256: ${{ needs.files.outputs.windows-manifest }}\n          KEY: ${{ secrets.WINDOWS_SIGNING_OTP_SECRET }}\n"
  ],
  [
    "5",
    "        timeout-minutes: 2\n        if: failure()\n",
    "        timeout-minutes: 2\n        if: failure()\n        env:\n          LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"
  ],
  ["8", "      - name: Sign the account in\n", "      - name: Sign the account in\n        continue-on-error: true\n"],
  ["8", "  windows:\n", "  windows:\n    continue-on-error: true\n"],
  ["15", "    runs-on: windows-2025\n", "    runs-on: [self-hosted, windows, x64]\n"],
  ["15", "    name: the Windows files, signed\n", "    name: the Windows files\n"],
  ["15", `    if: ${hasWindows}\n    runs-on: windows-2025`, "    runs-on: windows-2025"],
  [
    "15",
    "  windows:\n    name: the Windows files, signed\n    needs: files\n",
    "  windows:\n    name: the Windows files, signed\n"
  ],
  ["15", "    environment: windows-signing\n", ""],
  ["15", "    environment: windows-signing\n", "    environment: windows-signing-other\n"],
  ["15", "    environment: windows-signing\n", "    environment:\n      name: ${{ vars.ENVIRONMENT }}\n"],
  ["15", "  list:\n    name:", "  list:\n    environment: windows-signing\n    name:"],
  [
    "15",
    "        shell: powershell -NoLogo -NoProfile -NonInteractive -Command \". '{0}'\"\n",
    "        shell: powershell -NoLogo -Command \". '{0}'\"\n"
  ],
  ["15", "          sparse-checkout: infra/release/windows\n", "          sparse-checkout: infra/release\n"],
  [
    "15",
    "          sparse-checkout: infra/release/windows\n          sparse-checkout-cone-mode: false\n",
    "          sparse-checkout: infra/release/windows\n"
  ],
  [
    "15",
    "      - name: Install the signing client\n",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020\n      - name: Install the signing client\n"
  ],
  [
    "15",
    "install-client.ps1 \"$env:RUNNER_TEMP\\client\"",
    "install-client.ps1 \"$env:RUNNER_TEMP\\client\" -Pin other.txt"
  ],
  [
    "15",
    "        if: failure()\n        run: infra/release/windows/show-windows.ps1",
    "        run: infra/release/windows/show-windows.ps1"
  ],
  [
    "15",
    "        if: always()\n        run: infra/release/windows/sign-out.ps1",
    "        run: infra/release/windows/sign-out.ps1"
  ],
  [
    "15",
    "        if: always()\n        run: infra/release/windows/sign-out.ps1",
    "        if: success()\n        run: infra/release/windows/sign-out.ps1"
  ],
  [
    "15",
    "        timeout-minutes: 3\n        env:\n          WINDOWS_SIGNING_LOGIN",
    "        env:\n          WINDOWS_SIGNING_LOGIN"
  ],
  ["15", "    environment: windows-signing\n    timeout-minutes: 60\n", "    environment: windows-signing\n"],
  [
    "15",
    "    environment: windows-signing\n    timeout-minutes: 60\n",
    "    environment: windows-signing\n    timeout-minutes: 45\n"
  ],
  // A download that could take the time the sign-out needs, and one with no limit.
  [
    "15",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        timeout-minutes: 3\n",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        timeout-minutes: 45\n"
  ],
  [
    "15",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        timeout-minutes: 3\n",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n"
  ],
  // The limits at the job's 60 minutes exactly, with nothing left for the runner.
  [
    "15",
    "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n        timeout-minutes: 3\n",
    "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n        timeout-minutes: 8\n"
  ],
  [
    "15",
    "      - name: Install the signing client\n        timeout-minutes: 15\n",
    "      - name: Install the signing client\n        timeout-minutes: 5\n"
  ],
  [
    "15",
    "      - name: Install the signing client\n        timeout-minutes: 15\n",
    "      - name: Install the signing client\n"
  ],
  // The client installed after the sign-in, which would then run with no client to sign in.
  [
    "15",
    "      - name: Install the signing client\n        timeout-minutes: 15\n"
    + "        run: infra/release/windows/install-client.ps1 \"$env:RUNNER_TEMP\\client\"\n"
    + windowsGateAgainComment
    + windowsGateAgainStep
    + "      # The one step given the account's sign-in and one-time-code link, each\n"
    + "      # by its own name.\n"
    + "      - name: Sign the account in\n        timeout-minutes: 3\n        env:\n"
    + "          WINDOWS_SIGNING_LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"
    + "          WINDOWS_SIGNING_OTP_SECRET: ${{ secrets.WINDOWS_SIGNING_OTP_SECRET }}\n"
    + "        run: infra/release/windows/sign-in.ps1\n",
    windowsGateAgainComment
    + windowsGateAgainStep
    + "      - name: Sign the account in\n        timeout-minutes: 3\n        env:\n"
    + "          WINDOWS_SIGNING_LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"
    + "          WINDOWS_SIGNING_OTP_SECRET: ${{ secrets.WINDOWS_SIGNING_OTP_SECRET }}\n"
    + "        run: infra/release/windows/sign-in.ps1\n"
    + "      - name: Install the signing client\n        timeout-minutes: 15\n"
    + "        run: infra/release/windows/install-client.ps1 \"$env:RUNNER_TEMP\\client\"\n"
  ],
  [
    "15",
    "      - name: Sign, time stamp and check the files\n",
    "      - name: Something more\n        timeout-minutes: 3\n        run: infra/release/windows/make-stand-ins.ps1\n      - name: Sign, time stamp and check the files\n"
  ],
  // sign-files.ps1 signs with the release's own certificate, the one certificate.txt names, and no other.
  [
    "15",
    "-Manifest \"$env:RUNNER_TEMP\\unsigned\\manifest.txt\"\n",
    "-Manifest \"$env:RUNNER_TEMP\\unsigned\\manifest.txt\" -Certificate \"$env:RUNNER_TEMP\\certificate.txt\"\n"
  ],
  // The check gone, made to run on a condition, given no event or no token,
  // made to run something else, made not to stop the job, given a secret, or
  // the job made to go on past it.
  ["20", windowsGateStep, ""],
  ["20", windowsGateAgainStep, ""],
  [
    "20",
    "      - name: Refuse to sign unless the repository is still public\n",
    "      - name: Refuse to sign unless the repository is still public\n        if: ${{ github.event.repository.visibility != 'public' }}\n"
  ],
  [
    "20",
    "      - name: Refuse to sign unless the repository is still public\n",
    "      - name: Refuse to sign unless the repository is still public\n        continue-on-error: true\n"
  ],
  // A step between the check again and the sign-in.
  [
    "20",
    windowsGateAgainStep,
    windowsGateAgainStep + "      - name: Something more\n        timeout-minutes: 1\n        run: Write-Output more\n"
  ],
  [
    "20",
    "      - name: Refuse to sign unless the repository is public\n",
    "      - name: Refuse to sign unless the repository is public\n        if: ${{ github.event.repository.visibility != 'public' }}\n"
  ],
  ["20", "          EVENT_VISIBILITY: ${{ github.event.repository.visibility }}\n", ""],
  [
    "20",
    "          EVENT_VISIBILITY: ${{ github.event.repository.visibility }}\n",
    "          EVENT_VISIBILITY: public\n"
  ],
  [
    "20",
    "        env:\n          EVENT_VISIBILITY",
    "        env:\n          GITHUB_API_URL: https://api.github.example\n          EVENT_VISIBILITY"
  ],
  [
    "20",
    "          GITHUB_TOKEN: ${{ github.token }}\n        run: infra/release/windows/check-public.ps1\n",
    "        run: infra/release/windows/check-public.ps1\n"
  ],
  ["20", `        run: ${windowsGateRun}\n`, "        run: Write-Output public\n"],
  ["20", `        run: ${windowsGateRun}\n`, `        continue-on-error: true\n        run: ${windowsGateRun}\n`],
  [
    "20",
    "          GITHUB_TOKEN: ${{ github.token }}\n        run: infra/release/windows/check-public.ps1\n",
    "          GITHUB_TOKEN: ${{ github.token }}\n          LOGIN: ${{ secrets.WINDOWS_SIGNING_LOGIN }}\n"
    + "        run: infra/release/windows/check-public.ps1\n"
  ],
  ["20", "    environment: windows-signing\n", "    environment: windows-signing\n    continue-on-error: true\n"],
  ["16", "    tags:\n", "    tags:\n      - \"release-[0-9]+.[0-9]+.[0-9]+.[0-9]+\"\n"],
  [
    "16",
    "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9]+\"\n",
    "      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+-[0-9]+\"\n      - \"browser-[0-9]+.[0-9]+.[0-9]+.[0-9]+.[0-9]+\"\n"
  ],
  [
    "2",
    "      # To read the run's jobs, delete its artifacts and cancel it.\n      actions: write",
    "      actions: write\n      packages: read"
  ],
  ["5", "  windows-approval:\n", "  windows-approval:\n    env:\n      GITHUB_TOKEN: ${{ github.token }}\n"],
  ["15", "  windows-approval:\n", "  windows-approval:\n    environment: windows-signing\n"],
  [
    "18",
    "    name: the approval of the Windows signing, waited for a bounded time\n    needs: files\n",
    "    name: the approval of the Windows signing, waited for a bounded time\n"
  ],
  [
    "18",
    "    needs: files\n    if: needs.files.outputs.windows != ''\n    runs-on: ubuntu-24.04\n    timeout-minutes: 90\n",
    "    needs: files\n    runs-on: ubuntu-24.04\n    timeout-minutes: 90\n"
  ],
  [
    "18",
    "    runs-on: ubuntu-24.04\n    timeout-minutes: 90\n",
    "    runs-on: [self-hosted, linux, x64, xrio-bench]\n    timeout-minutes: 90\n"
  ],
  ["18", "          window=60\n", "          window=600\n"],
  ["18", "          window=60\n          job=", "          job="],
  ["18", "            sleep 60\n", "            sleep 600\n"],
  ["18", "[[ $state == in_progress || $state == completed ]]", "[[ $state != waiting ]]"],
  [
    "18",
    "                if gh api -X POST \"repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/cancel\"; then",
    "                if false; then"
  ],
  ["18", "              for _ in $(seq 10); do\n", "              for _ in $(seq 1); do\n"],
  ["18", "                sleep 30\n", ""],
  [
    "18",
    "are not signed.\"\n                  exit 1\n",
    "are not signed.\"\n                  exit 0\n"
  ],
  [
    "18",
    "are not signed.\"\n              exit 1\n",
    "are not signed.\"\n              exit 0\n"
  ],
  ["18", "jobs=$(timeout 20 gh api", "jobs=$(gh api"],
  ["18", "jobs=$(timeout 20 gh api", "jobs=$(timeout 200 gh api"],
  ["18", "          deadline=$((start + window * 60))\n", "          deadline=$((start + window * 75))\n"],
  ["18", "                deadline=$((asked + window * 60))\n", "                deadline=$((asked + window * 75))\n"],
  ["18", "                deadline=$((asked + window * 60))\n", ""],
  ["18", "&& ((asked <= start)); then", "; then"],
  ["18", "&& ((asked <= start)); then", "&& ((asked <= $(date +%s))); then"],
  [
    "18",
    "              elif [[ $name == \"$files\" && -z $anchored &&",
    "              elif [[ $name == \"$files\" && -n $anchored &&"
  ],
  ["18", "could not be read: the window runs from this job's start until a read gives it.", "could not be read."],
  ["18", "            if [[ -z $anchored && -z ${warned:-} ]]; then\n", "            if false; then\n"],
  ["18", "          files=\"the release's files, gathered and checked\"\n", "          files=\"the files\"\n"],
  ["18", "[.name, .status, .completed_at // \\\"\\\"]", "[.name, .status, .started_at // \\\"\\\"]"],
  ["18", "                state=$status\n", "                state=$status\n                break\n"],
  [
    "18",
    "            if (($(date +%s) >= deadline)); then\n",
    "            if (($(date +%s) >= deadline + 60)); then\n"
  ],
  ["18", "              if bash infra/release/remove-artifacts.sh; then\n", "              if true; then\n"],
  [
    "18",
    "so the run is not cancelled. Cancel it by hand now, so that remove-artifacts runs.",
    "so the run is not cancelled."
  ],
  [
    "18",
    "macos-unsigned, macos-signed, windows-unsigned, windows-signed and release-files still listed",
    "the artifacts still listed"
  ],
  [
    "18",
    "    timeout-minutes: 90\n    permissions:\n      # To read the run's jobs",
    "    timeout-minutes: 60\n    permissions:\n      # To read the run's jobs"
  ],
  ["18", "/actions/runs/$GITHUB_RUN_ID/cancel\"", "/actions/runs/1/cancel\""],
  ["18", "          job=\"the Windows files, signed\"\n", "          job=\"the Windows files\"\n"],
  [
    "18",
    "          sparse-checkout: infra/release/remove-artifacts.sh\n          sparse-checkout-cone-mode: false\n      - name: Delete the artifacts and cancel",
    "          sparse-checkout: infra/release\n          sparse-checkout-cone-mode: false\n      - name: Delete the artifacts and cancel"
  ],
  // A windows approved after the deletion: its download made to pass without the artifact, or signing past a failure.
  [
    "18",
    "          name: windows-unsigned\n          path: ${{ runner.temp }}/unsigned\n",
    "          pattern: windows-unsigned*\n          path: ${{ runner.temp }}/unsigned\n"
  ],
  [
    "18",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        timeout-minutes: 3\n        with:\n          name: windows-unsigned\n",
    "      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        timeout-minutes: 3\n        if: always()\n        with:\n          name: windows-unsigned\n"
  ],
  [
    "18",
    "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n        timeout-minutes: 3\n        with:\n          name: windows-signed\n",
    "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n        timeout-minutes: 3\n        if: always()\n        with:\n          name: windows-signed\n"
  ],
  ["17", "      windows: ${{ steps.windows.outputs.name }}\n", ""],
  ["17", "      windows-manifest: ${{ steps.windows.outputs.manifest }}\n", ""],
  [
    "17",
    "          archives=(\"$RUNNER_TEMP\"/release/xrio-browser-*-win32-*.tar.xz)\n",
    "          archives=(/opt/xrio/releases/\"$GITHUB_REF_NAME\"/xrio-browser-*-win32-*.tar.xz)\n"
  ],
  ["17", "infra/release/windows/signed-files.txt \\\n", "\"$RUNNER_TEMP/list.txt\" \\\n"],
  [
    "17",
    "            echo \"manifest=${sum%% *}\" >>\"$GITHUB_OUTPUT\"\n",
    "            echo \"manifest=0000\" >>\"$GITHUB_OUTPUT\"\n"
  ],
  [
    "17",
    "          ((${#archives[@]} <= 1)) || {\n            echo \"::error::The release holds ${#archives[@]} Windows",
    "          ((1)) || {\n            echo \"::error::The release holds ${#archives[@]} Windows"
  ],
  ["17", "        if: steps.windows.outputs.name != ''\n", "        if: always()\n"],
  ["17", "          path: ${{ runner.temp }}/windows-unsigned\n", "          path: ${{ runner.temp }}/release\n"],
  [
    "17",
    "          SHA256: ${{ needs.files.outputs.windows-manifest }}\n",
    "          SHA256: ${{ needs.files.outputs.sums }}\n"
  ],
  ["17", "          if ($sum -cne $env:SHA256) {", "          if ($false) {"],
  [
    "17",
    "          name: windows-unsigned\n          path: ${{ runner.temp }}/unsigned\n",
    "          name: windows-unsigned\n          path: ${{ runner.temp }}/other\n"
  ],
  ["17", "      sha256: ${{ steps.give.outputs.sha256 }}\n    # Windows PowerShell", "    # Windows PowerShell"],
  [
    "17",
    "          name: windows-signed\n          path: ${{ runner.temp }}/windows-signed.tar\n",
    "          name: windows-signed\n          path: ${{ runner.temp }}/unsigned\n"
  ],
  ["17", "-C \"$env:RUNNER_TEMP\\unsigned\\files\" .", "-C \"$env:RUNNER_TEMP\\unsigned\" ."],
  ["12", "    needs: [files, macos, windows]\n", "    needs: [files, macos]\n"],
  ["12", " && (needs.windows.result == 'success' || needs.windows.result == 'skipped') }}", " }}"],
  [
    "17",
    "      - name: Take the signed Windows files\n        if: needs.files.outputs.windows != ''\n",
    "      - name: Take the signed Windows files\n"
  ],
  [
    "17",
    "          name: windows-signed\n          path: ${{ runner.temp }}/windows-signed\n",
    "          name: windows-signed\n          path: ${{ runner.temp }}/release\n"
  ],
  [
    "17",
    "      - name: Check the signed files against the SHA-256 windows gave\n        if: needs.files.outputs.windows != ''\n",
    "      - name: Check the signed files against the SHA-256 windows gave\n        if: always()\n"
  ],
  [
    "17",
    "          SHA256: ${{ needs.windows.outputs.sha256 }}\n",
    "          SHA256: ${{ needs.files.outputs.windows-manifest }}\n"
  ],
  [
    "17",
    "          echo \"$SHA256  $RUNNER_TEMP/windows-signed/windows-signed.tar\" | sha256sum --check --strict\n",
    "          echo \"$SHA256  $RUNNER_TEMP/windows-signed/windows-signed.tar\" | sha256sum --check --strict || true\n"
  ],
  [
    "17",
    "      - name: Put the signed Windows archive in place\n        if: needs.files.outputs.windows != ''\n",
    "      - name: Put the signed Windows archive in place\n        if: always()\n"
  ],
  [
    "17",
    "          bash infra/release/place-signed.sh \"$RUNNER_TEMP/release\" \"$WINDOWS\"",
    "          echo \"$WINDOWS\""
  ],
  [
    "17",
    "          WINDOWS: ${{ needs.files.outputs.windows }}\n",
    "          WINDOWS: ${{ needs.files.outputs.windows }}\n          CERTIFICATE: certificate.txt\n"
  ],
  [
    "17",
    "            \"$RUNNER_TEMP/windows-signed/windows-signed.tar\"\n      # Its release's tag",
    "            \"$RUNNER_TEMP/windows-signed/windows-signed.tar\" --certificate \"$RUNNER_TEMP/certificate.txt\"\n      # Its release's tag"
  ],
  [
    "6",
    "      - name: Put the signed Windows archive in place\n",
    "      - name: Put the signed Windows archive in its place\n"
  ],
  // 19. windows-verify.
  ["19", "    name: the Windows archive, verified on Windows\n", "    name: the Windows archive, checked\n"],
  [
    "19",
    "    needs: [files, draft, sign]\n    if: ${{ !cancelled() && needs.files.outputs.windows != '' && ",
    "    needs: [files, draft]\n    if: ${{ !cancelled() && needs.files.outputs.windows != '' && "
  ],
  [
    "19",
    "    if: ${{ !cancelled() && needs.files.outputs.windows != '' && needs.draft.result",
    "    if: ${{ !cancelled() && needs.draft.result"
  ],
  [
    "19",
    " && needs.draft.result == 'success' && needs.sign.result == 'success' }}\n    runs-on: windows-2025",
    " && needs.draft.result == 'success' }}\n    runs-on: windows-2025"
  ],
  [
    "19",
    "    runs-on: windows-2025\n    timeout-minutes: 40\n",
    "    runs-on: [self-hosted, windows, x64]\n    timeout-minutes: 40\n"
  ],
  ["19", "    runs-on: windows-2025\n    timeout-minutes: 40\n", "    runs-on: windows-2025\n"],
  [
    "2",
    "      # To check out the tagged commit while the repository is private.\n      contents: read\n    defaults:\n      run:\n        shell: bash\n    steps:\n      # The runner's git converts",
    "      contents: write\n    defaults:\n      run:\n        shell: bash\n    steps:\n      # The runner's git converts"
  ],
  [
    "15",
    "    runs-on: windows-2025\n    timeout-minutes: 40\n",
    "    runs-on: windows-2025\n    environment: windows-signing\n    timeout-minutes: 40\n"
  ],
  [
    "19",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n      - name: Start the listener watch\n        timeout-minutes: 3\n        shell: pwsh\n        run: infra/ci-runner/watch-listeners.ps1 start",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n      - name: Start the listener watch\n        timeout-minutes: 3\n        shell: pwsh\n        run: infra/ci-runner/watch-listeners.ps1 start"
  ],
  [
    "19",
    "        timeout-minutes: 3\n        shell: pwsh\n        run: infra/ci-runner/watch-listeners.ps1 start \"$env:RUNNER_TEMP\\listeners\"\n      - uses: actions/download-artifact",
    "        timeout-minutes: 3\n        shell: pwsh\n        run: infra/ci-runner/watch-listeners.ps1 start \"$env:RUNNER_TEMP\\listeners\"\n        if: always()\n      - uses: actions/download-artifact"
  ],
  [
    "19",
    "          name: release-list-signed\n          path: ${{ runner.temp }}/signed\n      - name: Check the Windows archive",
    "          name: release-list-text\n          path: ${{ runner.temp }}/signed\n      - name: Check the Windows archive"
  ],
  [
    "19",
    "          SUMS: ${{ needs.draft.outputs.sums }}\n          WINDOWS:",
    "          SUMS: ${{ needs.files.outputs.sums }}\n          WINDOWS:"
  ],
  [
    "19",
    "-Sums \"$env:RUNNER_TEMP\\SHA256SUMS\" -Folder \"$env:RUNNER_TEMP\\unpacked\"\n",
    "-Sums \"$env:RUNNER_TEMP\\SHA256SUMS\" -Folder \"$env:RUNNER_TEMP\\unpacked\" -Certificate \"$env:RUNNER_TEMP\\other.txt\"\n"
  ],
  [
    "19",
    "      - name: Check the Windows archive against SHA256SUMS, and each of its files' signatures\n        timeout-minutes: 15\n",
    "      - name: Check the Windows archive against SHA256SUMS, and each of its files' signatures\n        timeout-minutes: 15\n        if: always()\n"
  ],
  // An install before the archive's checks: the order the rule holds.
  [
    "19",
    "      - name: Check the Windows archive against SHA256SUMS, and each of its files' signatures\n",
    "      - run: pnpm install --frozen-lockfile --ignore-scripts\n        timeout-minutes: 10\n      - name: Check the Windows archive against SHA256SUMS, and each of its files' signatures\n"
  ],
  [
    "19",
    "      # Node with node:ffi, as windows.yml's jobs install it.\n      - name: Install Node and pnpm\n        timeout-minutes: 5\n        run: bash infra/ci-runner/install-windows-tools.sh node\n",
    ""
  ],
  [
    "19",
    "      - name: Check the Windows archive against SHA256SUMS, and each of its files' signatures\n",
    "      - uses: actions/setup-node@0000000000000000000000000000000000000000\n      - name: Check the Windows archive against SHA256SUMS, and each of its files' signatures\n"
  ],
  [
    "19",
    "        run: pnpm install --frozen-lockfile --ignore-scripts\n",
    "        run: pnpm install --frozen-lockfile\n"
  ],
  [
    "19",
    "        run: pnpm install --frozen-lockfile --ignore-scripts\n",
    "        run: pnpm install --ignore-scripts\n"
  ],
  [
    "19",
    "      - name: Install the workspace, running no package's install scripts\n        timeout-minutes: 10\n",
    "      - name: Install the workspace, running no package's install scripts\n        timeout-minutes: 10\n        if: always()\n"
  ],
  [
    "19",
    "      - name: Install the draft's Windows build and start a Session from it\n        if: github.event.repository.visibility == 'public'\n",
    "      - name: Install the draft's Windows build and start a Session from it\n"
  ],
  [
    "19",
    "      - name: Install the draft's Windows build and start a Session from it\n        if: github.event.repository.visibility == 'public'\n",
    "      - name: Install the draft's Windows build and start a Session from it\n        if: always() && github.event.repository.visibility == 'public'\n"
  ],
  [
    "19",
    "          pwsh -NoProfile -NonInteractive -File infra/ci-runner/watch-listeners.ps1 check \"$RUNNER_TEMP\\\\listeners\"\n          node apps/xrio/scripts/install-draft.ts",
    "          node apps/xrio/scripts/install-draft.ts"
  ],
  [
    "19",
    "\"$RUNNER_TEMP\\\\signed\\\\release-list.json\" \"$RUNNER_TEMP\\\\handed\\\\release\\\\$WINDOWS\"",
    "\"$RUNNER_TEMP\\\\handed\\\\release\\\\release-list.unsigned.json\" \"$RUNNER_TEMP\\\\handed\\\\release\\\\$WINDOWS\""
  ],
  [
    "19",
    "      - name: Say why the build is not installed, in a rehearsal\n        if: github.event.repository.visibility != 'public'\n        run: echo \"::notice::The draft's Windows build was not installed.",
    "      - name: Say why the build is not installed, in a rehearsal\n        run: echo \"::notice::The draft's Windows build was not installed."
  ],
  [
    "19",
    "      - name: Stop the listener watch\n        if: always()\n        timeout-minutes: 3\n        shell: pwsh\n        run: infra/ci-runner/watch-listeners.ps1 stop \"$env:RUNNER_TEMP\\listeners\"\n\n  # The artifacts",
    "      - name: Stop the listener watch\n        timeout-minutes: 3\n        shell: pwsh\n        run: infra/ci-runner/watch-listeners.ps1 stop \"$env:RUNNER_TEMP\\listeners\"\n\n  # The artifacts"
  ],
  ["19", "      - name: Install Node and pnpm\n        timeout-minutes: 5\n", "      - name: Install Node and pnpm\n"],
  ["8", "  windows-verify:\n", "  windows-verify:\n    continue-on-error: true\n"],
  [
    "13",
    "    needs: [files, macos, windows, list, draft, windows-verify]\n",
    "    needs: [files, macos, windows, list, draft]\n"
  ]
]

// Each edit of remove-artifacts.sh, as the rule it must break, the text it
// replaces and its replacement.
const scriptEdits = [
  [
    "13",
    "names=(macos-unsigned macos-signed windows-unsigned windows-signed release-files)",
    "names=(macos-unsigned macos-signed release-files)"
  ],
  ["13", "    ((try < 7)) || break\n", "    break\n"],
  // The last listing's verdict follows a deletion it did not read.
  ["13", "    ((try < 7)) || break\n", ""],
  ["13", "        continue 2\n", "        break\n"],
  [
    "13",
    "  echo \"::error::An artifact named $name is still listed",
    "  continue\n  echo \"::error::An artifact named $name"
  ],
  ["13", "    for id in $ids; do\n      if gh api -X DELETE", "    for id in; do\n      if gh api -X DELETE"],
  [
    "13",
    "        echo \"No artifact named $name is listed.\"\n        continue 2\n",
    "        echo \"No artifact named $name is listed.\"\n"
  ],
  ["13", "exit \"$failed\"", "exit 0"],
  ["13", "/actions/runs/$GITHUB_RUN_ID/artifacts?name=$1", "/actions/artifacts?name=$1"],
  ["13", "      if [[ -z $ids ]]; then\n", "      if true; then\n"],
  [
    "13",
    "gh api -X DELETE \"repos/$GITHUB_REPOSITORY/actions/artifacts/$id\"",
    "gh api -X DELETE \"repos/$GITHUB_REPOSITORY/artifacts/$id\""
  ],
  ["13", " --jq '.artifacts[].id'", ""],
  // The deletions cut short: windows-approval then cancels with artifacts left.
  ["18", "for name in \"${names[@]}\"; do\n  if ! ids", "for name in macos-unsigned; do\n  if ! ids"]
]

const failures = problems(source).map((problem) => `release.yml: ${problem}`)
const ancestryRun = parse(source).jobs.files.steps.find((step) => step.name === ancestryStepName)?.run
if (ancestryRun) {
  const cwd = mkdtempSync(join(standIns, "tag-ancestry-"))
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com"
  }
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim()
  const onMain = "browser-150.0.7800.12"
  const offMain = "browser-150.0.7800.12-2"
  git("init", "-q", "-b", "main")
  git("commit", "-qm", "release commit", "--allow-empty")
  git("tag", onMain)
  git("commit", "-qm", "later main commit", "--allow-empty")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  git("switch", "-qc", "scratch", onMain)
  git("commit", "-qm", "scratch release commit", "--allow-empty")
  git("tag", offMain)
  for (const [tag, expected] of [[onMain, 0], [offMain, 1]]) {
    const GITHUB_SHA = git("rev-parse", tag)
    const result = spawnSync("bash", ["-e", "-c", ancestryRun], { cwd, env: { ...env, GITHUB_SHA } })
    if (result.status !== expected) {
      failures.push(`6: the ancestry check for ${tag} exited ${result.status}, expected ${expected}`)
    }
  }
}
for (const [index, [rule, from, to]] of edits.entries()) {
  const named = `edit ${index + 1}, for rule ${rule}, of ${JSON.stringify(from)}`
  if (!source.includes(from)) {
    failures.push(`${named}: its text is no longer in the workflow`)
    continue
  }
  if (!problems(source.replace(from, to)).some((problem) => problem.startsWith(`${rule}:`))) {
    failures.push(`${named}: it passes, though it breaks the rule`)
  }
}
// 20. The refusal moved after the sign-in.
if (!source.includes(windowsGateStep) || !source.includes(windowsSignInStep)) {
  failures.push("20: the refusal's or the sign-in's step is no longer in the workflow as written here")
} else if (
  !problems(source.replace(windowsGateStep, "").replace(windowsSignInStep, windowsSignInStep + windowsGateStep))
    .some((problem) => problem.startsWith("20:"))
) {
  failures.push("20: the refusal moved after the sign-in passes")
}
for (const [index, [rule, from, to]] of scriptEdits.entries()) {
  const named = `remove-artifacts.sh's edit ${index + 1}, for rule ${rule}, of ${JSON.stringify(from)}`
  if (!removeScript.includes(from)) {
    failures.push(`${named}: its text is no longer in the script`)
    continue
  }
  if (!problems(source, removeScript.replace(from, to)).some((problem) => problem.startsWith(`${rule}:`))) {
    failures.push(`${named}: it passes, though it breaks the rule`)
  }
}
for (const name of others) {
  failures.push(
    ...otherProblems(name, readFileSync(join(folder, name), "utf8")).map((problem) => `${name}: ${problem}`)
  )
}
// 16. The environment's rule takes every tag of the workflow's two forms, and
// none of the tags it must not take; and it takes the tags the workflow's
// patterns alone refuse.
const ruled = environmentPattern(environmentRule)
for (const tag of tagsTaken) {
  if (!ruled.test(tag)) failures.push(`16: the environment's rule does not take ${tag}, which starts the workflow`)
}
for (const tag of environmentLeaves) {
  if (ruled.test(tag)) failures.push(`16: the environment's rule takes ${tag}`)
}
for (const tag of environmentTakesWorkflowLeaves) {
  if (!ruled.test(tag)) failures.push(`16: the environment's rule refuses ${tag}, listed as one it takes`)
}
// A workflow that calls another and runs a step, with <job> among the
// calling job's keys and <variable> in the step's env.
const workflowWith = ({ job = "", variable = "          KEY: plain" }) =>
  [
    "on: push",
    "jobs:",
    "  call:",
    "    uses: ./.github/workflows/other.yml",
    ...(job ? [job] : []),
    "  run:",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - run: echo",
    "        env:",
    variable,
    ""
  ].join("\n")
// Each slip fails rule 10; another secret, and none, pass it.
const slips = [
  { variable: "          KEY: ${{ secrets.RELEASE_LIST_SIGNING_KEY }}" },
  ...[...macosSecrets, ...windowsSecrets].map((name) => ({ variable: `          KEY: \${{ secrets.${name} }}` })),
  { variable: "          KEY: ${{ secrets['windows_signing_otp_secret'] }}" },
  { job: "    environment: windows-signing" },
  { job: "    environment:\n      name: Windows-Signing" },
  { job: "    \"environment\": \"windows-\\x73igning\"" },
  { variable: "          KEY: ${{ secrets['notary_api_key'] }}" },
  { variable: "          KEY: ${{ secrets['release_list_signing_key'] }}" },
  { variable: "          KEY: \"${{ secrets.RELEASE_LIST_\\x53IGNING_KEY }}\"" },
  { variable: "          ALL: ${{ toJSON( secrets ) }}" },
  { variable: "          ALL: \"${{ to\\x4aSON(secrets) }}\"" },
  { job: "    secrets: inherit" },
  { job: "    secrets: \"inherit\"" },
  { job: "    \"secrets\": inherit" },
  { job: "    \"secr\\x65ts\": 'inherit'" },
  { job: "    \"Secrets\": \"Inherit\"" }
]
for (const slip of slips) {
  if (otherProblems("a workflow", workflowWith(slip)).length === 0) {
    failures.push(`10: a workflow with ${JSON.stringify(slip)} passes`)
  }
}
for (
  const fine of [
    {},
    { variable: "          KEY: ${{ secrets.ANOTHER_KEY }}" },
    { variable: "          GROUP: windows-signing-test-${{ github.ref }}" }
  ]
) {
  const found = otherProblems("a workflow", workflowWith(fine))
  if (found.length > 0) failures.push(`10: a workflow with ${JSON.stringify(fine)} fails: ${found.join(", ")}`)
}

if (failures.length > 0) {
  for (const failure of failures) process.stderr.write(`FAIL: ${failure}\n`)
  process.exit(1)
}
process.stdout.write(
  `release.yml holds its twenty rules, and each of ${edits.length} edits of it and ${scriptEdits.length} of `
    + "remove-artifacts.sh breaks the one it is written to; "
    + `no other of ${others.length} workflows reaches one of its eight secrets or the environment windows-signing, `
    + `and each of ${slips.length} slips is found\n`
)
