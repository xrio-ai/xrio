// SPDX-License-Identifier: AGPL-3.0-only
import { Layer } from "effect"
import * as WebhookOutbox from "../src/WebhookOutbox.ts"
import * as WebhookPost from "../src/WebhookPost.ts"

/**
 * What a Crawler keeps and checks its Crawls' webhooks with, as the Engine
 * gives it: the outbox, on the test's Storage, with its default lease; and
 * the webhooks' post under a Guard whose allow-list opens no destination.
 * Built so, neither can fail.
 */
export const crawlWebhooks = Layer.merge(WebhookOutbox.layer(), WebhookPost.layer({ allow: [] })).pipe(Layer.orDie)
