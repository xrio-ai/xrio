// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from "vitest/config"

// Unit tests run anywhere. Integration tests start a real browser named by
// XRIO_BROWSER_PATH and are skipped without it; browser/README.md says which
// browsers work. CI runs the unit tests only, until it has a browser build.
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
