// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Xrio Browser's own entries in its credits, as the repository holds them:
 * each folder of `browser/xrio/notices`, whose `README.chromium` Chromium's
 * license tool reads for the entry's name, address and license files. The
 * build's arguments name each folder, and `chrome://credits` shows each
 * entry; the tests that hold the two read the entries here.
 */
import { createHash } from "node:crypto"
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
export const readmeFields = (text: string): ReadonlyMap<string, string> => {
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

/** A GN string, its quotes included: any character but a quote or a backslash, or a backslash and the one after it. */
const gnString = String.raw`"(?:[^"\\]|\\[^])*"`

/**
 * The folders `text`, a GN file such as `browser/args/common.gn`, gives the
 * setting `extra_third_party_notice_dirs`, each string's value as GN reads
 * it, or none when the file does not set it to a list of strings. As in GN,
 * a `#` outside a string starts a comment that runs to the line's end, and
 * a backslash before a quote, a dollar sign or a backslash stands for that
 * character.
 */
export const noticeFoldersOf = (text: string): ReadonlyArray<string> | undefined => {
  const code = text.replace(new RegExp(`(${gnString})|#[^\n]*`, "g"), (_comment, string?: string) => string ?? "")
  const list = new RegExp(
    String.raw`^[ \t]*extra_third_party_notice_dirs[ \t]*=[ \t]*\[((?:${gnString}|[^\]"])*)\]`,
    "m"
  )
    .exec(code)?.[1]
  const strings = new RegExp(String.raw`^\s*(?:${gnString}\s*,\s*)*(?:${gnString}\s*)?$`)
  if (list === undefined || !strings.test(list)) return undefined
  return [...list.matchAll(new RegExp(gnString, "g"))].map(([string]) =>
    string.slice(1, -1).replace(/\\(["$\\])/g, "$1")
  )
}

/** A credit `chrome://credits` must list, written out here rather than read from the entries' folders. */
export interface RequiredCredit {
  /** The name the credits show. */
  readonly name: string
  /** The address the credits link it to. */
  readonly url: string
  /** The files its license text is, as Chromium's license tool joins them, from Chromium's source root. */
  readonly from: string
  /** The SHA-256, in hex, of that text as `shownText` gives it. */
  readonly sha256: string
}

/**
 * The credits a release's notices need beyond those Chromium's license tool
 * finds by itself: Xrio Browser, and code in the browser the tool misses or
 * gives in older words. Then two of the tool's own that the notices need
 * whole: libaom's, for the Alliance for Open Media's patent license, and
 * FFmpeg's, for the LGPL 2.1 of the separate media library.
 *
 * Each text is held whole by its hash, read from its files at Chromium
 * 156.0.8078.80 and the Rust toolchain that release pins, and found the same
 * on the credits page a release build of it wrote. A version move that
 * changes one fails the credits' parity test until that text is read again
 * and its hash written here.
 */
export const requiredCredits: ReadonlyArray<RequiredCredit> = [
  {
    name: "Xrio Browser",
    url: "https://github.com/xrio-dev/xrio",
    from: "xrio/notices/xrio-browser/LICENSE",
    sha256: "e759409d48ed8c7d1710186d8180a602bd81bfe1d7cb6713c780e761534648c9"
  },
  {
    name: "The Rust Standard Library",
    url: "https://github.com/rust-lang/rust",
    from: "third_party/rust-toolchain/share/doc/rustc/COPYRIGHT-library.html",
    sha256: "07ca08d0838ccbbfb79bf292741c7c4c45311f90784431d09af9a1e0b90a9469"
  },
  {
    name: "SipHash",
    url: "https://github.com/veorq/SipHash",
    from: "v8/third_party/siphash/LICENSE",
    sha256: "5537d4d10b76b81b6e8dfd8b644480a4b1efa332fbb0cdb61126c5be781ef7b4"
  },
  {
    name: "DFA UTF-8 Decoder",
    url: "http://bjoern.hoehrmann.de/utf-8/decoder/dfa/",
    from: "v8/third_party/utf8-decoder/LICENSE",
    sha256: "8d045c5f6fb6fddb06e4ab97c2b15d520e5b36b7106366bf3fd4a3b4cd564847"
  },
  {
    name: "Python's list sort, in V8's array sort",
    url: "https://github.com/python/cpython",
    from: "v8/third_party/v8/builtins/LICENSE",
    sha256: "f4f69651cfee181ff060ad4ce219dd3a08f7c4dc9115efe321c89af1a93ab499"
  },
  {
    name: "valgrind",
    url: "https://valgrind.org/",
    from: "v8/third_party/valgrind/LICENSE",
    sha256: "6856ef7999fd470f6adee999386fbe84d39abe654e4d12365118e7d34cd6029b"
  },
  {
    name: "AOCL-LibM",
    url: "https://github.com/amd/aocl-libm-ose",
    from: "xrio/notices/aocl-libm/LICENSE",
    sha256: "92ee8b8848a123653c34251e7f73ca6edb402e636210330e1475ee0e280a8483"
  },
  {
    name: "2-dim General Purpose FFT (Fast Fourier/Cosine/Sine Transform) Package",
    url: "https://www.kurims.kyoto-u.ac.jp/~ooura/fft.html",
    from: "xrio/notices/fft2d/LICENSE",
    sha256: "a128f1b097ab90b5c0c490d8765c86bd1b6cc9cebbaafa558354977a49e2556e"
  },
  {
    name: "Alliance for Open Media Video Codec",
    url: "https://aomedia.googlesource.com/aom/",
    from: "third_party/libaom/source/libaom/LICENSE, third_party/libaom/source/libaom/PATENTS",
    sha256: "4b3f74053d38f2b1426c271e68d6a2a0e2ec94cbff5582a32bd98b9f09dd473f"
  },
  {
    name: "ffmpeg",
    url: "https://git.ffmpeg.org/ffmpeg.git",
    from: "third_party/ffmpeg/CREDITS.chromium",
    sha256: "903a6faa336b60d419bc6eb2bcffe4ca8bd9446735e5de4fcc901c80e9f22327"
  }
]

/**
 * `text`, a license text, as the credits page's `pre` gives it: each line
 * ending one line feed, as an HTML parser makes them, and its ends trimmed.
 */
const shownText = (text: string): string => text.replace(/\r\n?/g, "\n").trim()

/** The SHA-256, in hex, of `text` as `shownText` gives it. */
export const shownDigest = (text: string): string => createHash("sha256").update(shownText(text), "utf8").digest("hex")

/** Each entry of `noticesFolder`, in its folders' order by name. */
export const noticeEntries = (): ReadonlyArray<NoticeEntry> =>
  readdirSync(join(root, noticesFolder)).toSorted().map((folder) => {
    const fields = readmeFields(readFileSync(join(root, noticesFolder, folder, "README.chromium"), "utf8"))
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
