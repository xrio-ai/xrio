// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Effect, Layer } from "effect"
import * as Playbook from "../src/Playbook.ts"
import * as Storage from "../src/Storage.ts"

/** The Playbooks, with `settings`, on `storage`, under `floor` if given, until the scope closes. */
export const openPlaybooks = (
  storage: Storage.Storage["Service"],
  settings: Playbook.PlaybookSettingsInput = {},
  floor?: Storage.Floor
) =>
  Playbook.layer(settings, floor).pipe(
    Layer.provide(Layer.succeed(Storage.Storage, storage)),
    Layer.build,
    Effect.map(Context.get(Playbook.Playbooks))
  )

/** The message of a log line: its first part, when it was given several. */
export const messageOf = (logged: unknown): unknown => Array.isArray(logged) ? logged[0] : logged
