// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Installs a browser release's draft build on this machine as
 * `xrio browser install` installs the build a release pins, and starts a
 * Session from it (`DraftInstall`):
 *
 *   node apps/xrio/scripts/install-draft.ts --platform PLATFORM --folder FOLDER LIST ARCHIVE
 *
 * LIST is the draft's `release-list.json`, as it is served, signed, and must
 * verify by this checkout's own keys. ARCHIVE is the draft's archive for
 * PLATFORM, such as `win32-x64`, which must be this machine's: it must be
 * the download the list's newest build gives for PLATFORM, by its length and
 * SHA-256. The build is installed into FOLDER's browser directory, with
 * FOLDER's own state directory, neither of which may be there yet, and
 * `xrio fetch`, run from this checkout's source with its Engine in its own
 * process, starts a Session from it that reads a page served on 127.0.0.1;
 * the Session's config and location database are written in a temporary
 * folder of their own, not in FOLDER. It
 * needs no token and reads none. It exits 0 only when the build installed
 * and the Session read the page, and otherwise prints why and exits 1.
 *
 * Stated limit: the one step of `xrio browser install` not run here is its own
 * fetch from the release's public addresses, which do not serve a draft. The
 * caller downloads LIST and ARCHIVE from the same draft before it runs the
 * script, which serves them to the install on 127.0.0.1. It installs the
 * browser alone: the location database the install fetches after it is not
 * among the files given, so its Session runs with an empty location
 * database, and a passed run says nothing of the release's database.
 */
import { main } from "./DraftInstall.ts"

main()
