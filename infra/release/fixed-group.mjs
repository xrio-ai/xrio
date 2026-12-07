// SPDX-License-Identifier: AGPL-3.0-only

const matches = (pattern, name) =>
  new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join("[^/]*")}$`, "u")
    .test(name)

/** Match packages in the Changesets fixed group that shares the command's release version. */
export const releaseGroup = (config) => {
  const group = (config.fixed ?? []).find((patterns) => patterns.some((pattern) => matches(pattern, "xrio-dev")))
  return group === undefined ? undefined : (name) => group.some((pattern) => matches(pattern, name))
}
