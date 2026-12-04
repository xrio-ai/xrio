// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as UserNamespaces from "../src/UserNamespaces.ts"
import { type HostSigns, procWith, restrictedHost, statusWithSeccomp, unreadable } from "./RestrictedHost.ts"

/** Whether a host with `signs` is said to restrict user namespaces with AppArmor. */
const restricted = (signs: HostSigns) =>
  Effect.gen(function*() {
    const root = yield* procWith(signs)
    return yield* UserNamespaces.restrictedByAppArmor().pipe(Effect.provideService(UserNamespaces.ProcRoot, root))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("UserNamespaces.restrictedByAppArmor", () => {
  it.effect("holds on Ubuntu 24.04 as it starts, read from an unconfined process", () =>
    Effect.gen(function*() {
      assert.isTrue(yield* restricted(restrictedHost))
      // A kernel without Debian's switch, and one without AppArmor's own file for the label, as before stacking.
      assert.isTrue(yield* restricted({ ...restrictedHost, "sys/kernel/unprivileged_userns_clone": undefined }))
      assert.isTrue(yield* restricted({ ...restrictedHost, "self/attr/apparmor/current": undefined }))
    }))

  it.effect("does not hold where the restriction is off, or its setting is missing or unreadable", () =>
    Effect.gen(function*() {
      for (const value of ["0\n", undefined, unreadable, "", "yes\n"] as const) {
        assert.isFalse(
          yield* restricted({ ...restrictedHost, "sys/kernel/apparmor_restrict_unprivileged_userns": value }),
          String(value)
        )
      }
    }))

  it.effect("does not hold where user namespaces are off another way, which no profile lifts", () =>
    Effect.gen(function*() {
      // On Ubuntu 24.04 with user.max_user_namespaces=0, Xrio Browser printed the same line as with the restriction alone.
      assert.isFalse(yield* restricted({ ...restrictedHost, "sys/user/max_user_namespaces": "0\n" }))
      assert.isFalse(yield* restricted({ ...restrictedHost, "sys/user/max_user_namespaces": undefined }))
      assert.isFalse(yield* restricted({ ...restrictedHost, "sys/kernel/unprivileged_userns_clone": "0\n" }))
      // There, but hidden, as a service's sandbox can hide it while it holds 0: unlike a kernel without it.
      assert.isFalse(yield* restricted({ ...restrictedHost, "sys/kernel/unprivileged_userns_clone": unreadable }))
      // There, but read empty, as a read-only bind of /dev/null over it reads while the setting under it may be 0.
      assert.isFalse(yield* restricted({ ...restrictedHost, "sys/kernel/unprivileged_userns_clone": "" }))
    }))

  it.effect("does not hold for a process AppArmor confines, as in a container, or whose label cannot be read", () =>
    Effect.gen(function*() {
      // In a container under Docker's default AppArmor profile on that host, Xrio Browser printed the same line.
      const docker = "docker-default (enforce)\n"
      assert.isFalse(
        yield* restricted({ ...restrictedHost, "self/attr/apparmor/current": docker, "self/attr/current": docker })
      )
      // AppArmor's own file wins over the one another module may hold.
      assert.isFalse(yield* restricted({ ...restrictedHost, "self/attr/apparmor/current": docker }))
      // There but hidden, it is not passed over for the file another module may hold.
      assert.isFalse(yield* restricted({ ...restrictedHost, "self/attr/apparmor/current": unreadable }))
      assert.isFalse(
        yield* restricted({
          ...restrictedHost,
          "self/attr/apparmor/current": undefined,
          "self/attr/current": undefined
        })
      )
    }))

  it.effect("does not hold for a process under a seccomp filter, which no profile lifts, or whose mode cannot be read", () =>
    Effect.gen(function*() {
      // As a systemd service with RestrictNamespaces=, whose filter refuses user namespaces to the browser it starts.
      assert.isFalse(yield* restricted({ ...restrictedHost, "self/status": statusWithSeccomp(2) }))
      assert.isFalse(yield* restricted({ ...restrictedHost, "self/status": statusWithSeccomp(1) }))
      assert.isFalse(yield* restricted({ ...restrictedHost, "self/status": "Name:\tnode\n" }))
      assert.isFalse(yield* restricted({ ...restrictedHost, "self/status": undefined }))
    }))
})
