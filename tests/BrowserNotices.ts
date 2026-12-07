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
