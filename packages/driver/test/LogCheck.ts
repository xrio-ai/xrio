// SPDX-License-Identifier: AGPL-3.0-only

/** What `infra/ci-runner/check-browser-logs.sh` said of a directory, and whether it passed. */
export interface CheckResult {
  readonly passed: boolean
  readonly output: string
}

/**
 * The one native assertion recorded as the baseline of AddressSanitizer
 * builds: Chromium's own font DCHECK, which such a build can print while the
 * browser shuts down, whatever the test did.
 */
const asanFontBaseline =
  /^\[[^\]\n]*:FATAL:third_party\/blink\/renderer\/core\/css\/remote_font_face_source\.cc:367\] DCHECK failed: temporary_font\.\s*$/

/**
 * The check's first line when it found native assertions. Each follows as
 * `<file>:<line>:<text>`, or `<line>:<text>` when the check read one file.
 */
const fatalHeading = "::error::A browser process hit a native fatal assertion:"

/**
 * Whether the check's verdict is the one a build gives a browser in which
 * nothing failed: a pass, or, on an AddressSanitizer build only, a failure on
 * that recorded baseline and nothing else. The check itself stays as strict:
 * any other assertion, or a file not kept in full, still fails this.
 */
export const passesForBuild = (result: CheckResult, variant: string | undefined): boolean => {
  if (result.passed) return true
  if (variant !== "asan") return false
  const [heading, ...assertions] = result.output.trim().split("\n")
  return heading === fatalHeading && assertions.length > 0 &&
    assertions.every((line) => asanFontBaseline.test(line.replace(/^(?:.*?\.log:)?\d+:/, "")))
}
