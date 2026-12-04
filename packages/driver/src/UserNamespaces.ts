// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Effect, FileSystem } from "effect"

/**
 * The folder Linux's process information is read from: `/proc`, unless a
 * test names a folder of its own that holds the same files.
 */
export const ProcRoot = Context.Reference<string>("xrio/driver/UserNamespaces/ProcRoot", {
  defaultValue: () => "/proc"
})

/** A file of `ProcRoot`, as Linux writes it, without its trailing newline or NUL; undefined where it cannot be read. */
const read = Effect.fnUntraced(function*(file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const root = yield* ProcRoot
  return yield* fileSystem.readFileString(`${root}/${file}`).pipe(
    Effect.map((text) => text.replace(/[\n\0]+$/u, "")),
    Effect.orElseSucceed(() => undefined)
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
 *   `kernel.unprivileged_userns_clone`, where the kernel has it, is not 0;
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
 * other security modules stack with AppArmor, and in `attr/current` before
 * them; and its seccomp mode on the `Seccomp:` line of `status`, 0 for none.
 */
export const restrictedByAppArmor = Effect.fn("UserNamespaces.restrictedByAppArmor")(function*() {
  if ((yield* read("sys/kernel/apparmor_restrict_unprivileged_userns")) !== "1") return false
  const most = yield* read("sys/user/max_user_namespaces")
  if (most === undefined || !/^[1-9][0-9]*$/u.test(most)) return false
  if ((yield* read("sys/kernel/unprivileged_userns_clone")) === "0") return false
  const label = (yield* read("self/attr/apparmor/current")) ?? (yield* read("self/attr/current"))
  if (label !== "unconfined") return false
  const status = yield* read("self/status")
  return status !== undefined && /^Seccomp:\s*0$/mu.test(status)
})
