// SPDX-License-Identifier: AGPL-3.0-only

/**
 * How many times longer than in a release or DCHECK run the integration
 * cases that give the browser a fixed time allow it. On an idle server, an
 * ASan build, which `browser/tools/run-asan.sh` names as the variant,
 * prepared a Session in 1.5 to 1.8 seconds where a release build took 0.12
 * to 0.18; there, and beside the whole integration suite, a stalled page
 * showed its first bytes within 100 ms, and "fetches the page in the time
 * asked for" took 7.0 of the 15 seconds this scale gives it. Of the ASan
 * runs that failed these cases, those whose server's load was recorded ran
 * beside builds or CI jobs; in one, after a 1.6-second Session, a stalled
 * page showed nothing within 750 ms. Disk-heavy work on the same server
 * slowed Session preparation to 8 seconds, more than this allows for.
 */
export const timeScale = process.env["XRIO_BROWSER_VARIANT"] === "asan" ? 3 : 1
