// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Effect, FileSystem } from "effect"

/**
 * The folder Linux's process information is read from: `/proc`, unless a
 * test names a folder of its own that holds the same files.
 */
export const ProcRoot = Context.Reference<string>("xrio/driver/UserNamespaces/ProcRoot", {
  defaultValue: () => "/proc"
})

/** What `read` gives for a file that does not exist, as a setting a kernel does not have. */
const absent = Symbol("absent")

/** What `read` gives for a file that is there but cannot be read, as one a service's sandbox hides. */
const unreadable = Symbol("unreadable")

/**
 * A file of `ProcRoot` as Linux writes it, without its trailing newline or
 * NUL; or `absent`, or `unreadable`.
 */
const read = Effect.fnUntraced(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const root = yield* ProcRoot
  return yield* fileSystem.readFileString(`${root}/${file}`).pipe(
    Effect.map((text): string | typeof absent | typeof unreadable => text.replace(/[\n\0]+$/u, "")),
    Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed(absent)),
    Effect.orElseSucceed(() => unreadable)
  )
})

/**
 * Whether this host restricts unprivileged user namespaces with AppArmor in
 * a way that an AppArmor profile for the browser lifts, as Ubuntu 23.10 and
 * later do. Each of these must be read and hold, or it is not said:
 *
 * - `kernel.apparmor_restrict_unprivileged_userns` is 1;
 * - user namespaces are not turned off another way, which no profile lifts:
 *   `user.max_user_namespaces` is above 0, and Debian's
 *   `kernel.unprivileged_userns_clone` is 1, or is absent from a kernel that
 *   does not have it;
 * - this process is unconfined, as AppArmor names it, so that the browser it
 *   starts is unconfined too until a profile names the browser's path, and
 *   the restriction is what meets the browser. A process in a profile of
 *   its own, as in a container on such a host, is held by that profile
 *   instead;
 * - this process runs under no seccomp filter, which the browser it starts
 *   would inherit and no AppArmor profile lifts, as a systemd service's
 *   `RestrictNamespaces=` refuses user namespaces with one.
 *
 * Linux gives a process's AppArmor label in `attr/apparmor/current` where
 * other security modules stack with AppArmor, and in `attr/current` on a
 * kernel without that file; and its seccomp mode on the `Seccomp:` line of
 * `status`, 0 for none.
 */
export const restrictedByAppArmor = Effect.fn("UserNamespaces.restrictedByAppArmor")(function*() {
  if ((yield* read("sys/kernel/apparmor_restrict_unprivileged_userns")) !== "1") return false
  const most = yield* read("sys/user/max_user_namespaces")
  if (typeof most !== "string" || !/^[1-9][0-9]*$/u.test(most)) return false
  // A kernel without Debian's switch has no such file. One that is there reads 1 when it allows them: hidden, or read
  // empty as a file mounted over it reads, it may hold 0.
  const clone = yield* read("sys/kernel/unprivileged_userns_clone")
  if (clone !== absent && clone !== "1") return false
  const stacked = yield* read("self/attr/apparmor/current")
  const label = stacked === absent ? yield* read("self/attr/current") : stacked
  if (label !== "unconfined") return false
  const status = yield* read("self/status")
  return typeof status === "string" && /^Seccomp:\s*0$/mu.test(status)
})
