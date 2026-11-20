// SPDX-License-Identifier: AGPL-3.0-only
// A process that prints its own soft limit on core files, as Node's report
// gives it: for the test that starts it as a worker process is started.
import { Schema } from "effect"

const Report = Schema.Struct({
  userLimits: Schema.Struct({ core_file_size_blocks: Schema.Struct({ soft: Schema.Unknown }) })
})
const { userLimits } = Schema.decodeUnknownSync(Report)(process.report.getReport())
process.stdout.write(`${String(userLimits.core_file_size_blocks.soft)}\n`)
