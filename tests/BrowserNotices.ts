// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Xrio Browser's own entries in its credits, as the repository holds them:
 * each folder of `browser/xrio/notices`, whose `README.chromium` Chromium's
 * license tool reads for the entry's name, address and license files. The
 * build's arguments name each folder, and `chrome://credits` shows each
 * entry; the tests that hold the two read the entries here.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** The repository's root, above this file's folder. */
export const root = fileURLToPath(new URL("../", import.meta.url))

/** The folder of the entries, from the root. */
const noticesFolder = "browser/xrio/notices"

/** One entry of Xrio Browser's credits. */
export interface NoticeEntry {
  /** Its folder's name, under `noticesFolder`. */
  readonly folder: string
  /** The name the credits show, its `Name` field. */
  readonly name: string
  /** The address the credits link it to, its `URL` field. */
  readonly url: string
  /**
   * The license files its `License File` field names, as written: from the
   * entry's folder, or, starting with `/`, from Chromium's source root,
   * which the repository does not hold.
   */
  readonly licenseFiles: ReadonlyArray<string>
  /**
   * The license text the credits show for it, as the license tool joins its
   * files, when the entry's folder holds them all; otherwise none, since the
   * text is a file of Chromium's tree.
   */
  readonly license: string | undefined
}

/**
 * The fields of `text`, a `README.chromium`, that the credits show, read as
 * Chromium's license tool reads them: each line, trimmed, that splits at its
 * first `": "` into a known field's name, in any case, and its value.
 */
const fieldsOf = (text: string): ReadonlyMap<string, string> => {
  const known = new Map(["Name", "URL", "License File"].map((field) => [field.toLowerCase(), field]))
  return new Map(
    text.split("\n").flatMap((line) => {
      const trimmed = line.trim()
      const at = trimmed.indexOf(": ")
      const field = at === -1 ? undefined : known.get(trimmed.slice(0, at).toLowerCase())
      return field === undefined ? [] : [[field, trimmed.slice(at + 2)] as const]
    })
  )
}

/** A credit `chrome://credits` must list, written out here rather than read from the entries' folders. */
export interface RequiredCredit {
  /** The name the credits show. */
  readonly name: string
  /** The address the credits link it to. */
  readonly url: string
  /**
   * Words its license text must hold, each as one run of words, with any
   * white space between them: its first words and its last, so that a cut
   * text fails, and any the credit is there for.
   */
  readonly holds: ReadonlyArray<string>
}

/**
 * The credits a release's notices need beyond those Chromium's license tool
 * finds by itself: Xrio Browser, and code in the browser the tool misses or
 * gives in older words. Then two of the tool's own that the notices need
 * whole: libaom's, for the Alliance for Open Media's patent license, and
 * FFmpeg's, for the LGPL 2.1 of the separate media library.
 */
export const requiredCredits: ReadonlyArray<RequiredCredit> = [
  {
    name: "Xrio Browser",
    url: "https://github.com/xrio-dev/xrio",
    holds: [
      "GNU AFFERO GENERAL PUBLIC LICENSE Version 3, 19 November 2007",
      "how to apply and follow the GNU AGPL, see <http://www.gnu.org/licenses/>."
    ]
  },
  {
    name: "The Rust Standard Library",
    url: "https://github.com/rust-lang/rust",
    holds: [
      "<title>Copyright notices for The Rust Standard Library</title>",
      "The Rust Standard Library is dual-licensed under Apache 2.0 and MIT terms.",
      "</html>"
    ]
  },
  {
    name: "SipHash",
    url: "https://github.com/veorq/SipHash",
    holds: ["CC0 1.0 Universal", "For more information, please see <http://creativecommons.org/publicdomain/zero/1.0/>"]
  },
  {
    name: "DFA UTF-8 Decoder",
    url: "http://bjoern.hoehrmann.de/utf-8/decoder/dfa/",
    holds: [
      "Copyright (c) 2008-2009 Bjoern Hoehrmann <bjoern@hoehrmann.de>",
      "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE."
    ]
  },
  {
    name: "Python's list sort, in V8's array sort",
    url: "https://github.com/python/cpython",
    holds: [
      "A. HISTORY OF THE SOFTWARE",
      "PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2",
      "ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE."
    ]
  },
  {
    name: "valgrind",
    url: "https://valgrind.org/",
    holds: [
      "Copyright (C) 2000-2010 Julian Seward. All rights reserved.",
      "EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE."
    ]
  },
  {
    name: "AOCL-LibM",
    url: "https://github.com/amd/aocl-libm-ose",
    holds: [
      "Copyright (C) 2008-2022 Advanced Micro Devices, Inc. All rights reserved.",
      "ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE."
    ]
  },
  {
    name: "2-dim General Purpose FFT (Fast Fourier/Cosine/Sine Transform) Package",
    url: "https://www.kurims.kyoto-u.ac.jp/~ooura/fft.html",
    holds: [
      "Copyright Takuya OOURA, 1996-2001",
      "You may use, copy, modify and distribute this code for any purpose (include commercial use) and without fee.",
      "Please refer to this package when you modify this code."
    ]
  },
  {
    name: "Alliance for Open Media Video Codec",
    url: "https://aomedia.googlesource.com/aom/",
    holds: [
      "Alliance for Open Media Patent License 1.0",
      "the Alliance for Open Media as a Final Deliverable for which this License was issued."
    ]
  },
  {
    name: "ffmpeg",
    url: "https://git.ffmpeg.org/ffmpeg.git",
    holds: ["GNU LESSER GENERAL PUBLIC LICENSE Version 2.1, February 1999", "END OF TERMS AND CONDITIONS"]
  }
]

/** `text` with each run of white space one space, and none at its ends. */
export const oneSpaced = (text: string): string => text.replace(/\s+/g, " ").trim()

/** Each entry of `noticesFolder`, in its folders' order by name. */
export const noticeEntries = (): ReadonlyArray<NoticeEntry> =>
  readdirSync(join(root, noticesFolder)).toSorted().map((folder) => {
    const fields = fieldsOf(readFileSync(join(root, noticesFolder, folder, "README.chromium"), "utf8"))
    const licenseFiles = (fields.get("License File") ?? "").split(",").map((file) => file.trim())
      .filter((file) => file !== "")
    return {
      folder,
      name: fields.get("Name") ?? "",
      url: fields.get("URL") ?? "",
      licenseFiles,
      license: licenseFiles.some((file) => file.startsWith("/"))
        ? undefined
        : licenseFiles.map((file) => readFileSync(join(root, noticesFolder, folder, file), "utf8")).join("\n\n")
    }
  })
