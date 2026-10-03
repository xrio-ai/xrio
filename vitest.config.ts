// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from "vitest/config"

// Unit tests run anywhere. Integration tests need a built Xrio Browser (see
// browser/README.md) and run in CI on the build server.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["{apps,packages}/*/test/**/*.test.ts"],
          exclude: ["**/*.integration.test.ts", "**/node_modules/**"]
        }
      },
      {
        test: {
          name: "integration",
          include: ["{apps,packages}/*/test/**/*.integration.test.ts"],
          passWithNoTests: true,
          testTimeout: 120_000,
          hookTimeout: 120_000
        }
      }
    ]
  }
})
