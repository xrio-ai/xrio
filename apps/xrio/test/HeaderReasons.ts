// SPDX-License-Identifier: AGPL-3.0-only
import { Telemetry } from "@xrio-dev/engine"

// The reasons `XRIO_OTLP_HEADERS` is refused, as `xrio` gives them, for the tests that read them.

const namesRefused = `it holds a character no header name may, or it is one the export cannot send as given: ${
  Telemetry.unsendableHeaderNames.join(", ")
}`

/** Why the `index`th header's name is refused. */
export const nameRefused = (index: number) => `header ${index}'s name cannot be sent: ${namesRefused}`

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

/** Every reason a list of headers cannot be read, none of which holds any of its text. */
export const unreadable = new RegExp(
  `^header \\d+( has no "="| has the name of an earlier one|'s value is not percent-encoded as it must be|'s name cannot be sent: ${
    escaped(namesRefused)
  }|'s value has a character no header may hold)$`
)
