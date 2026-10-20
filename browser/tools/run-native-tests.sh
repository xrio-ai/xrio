#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs a native filter with output suitable for result and diagnostic checks.
set -euo pipefail

if (( $# != 3 )); then
  echo 'usage: run-native-tests.sh <binary> <filter> <summary-file>' >&2
  exit 2
fi

# With one worker and bot mode off, children inherit the log directly. Bot
# mode truncates output to per-test snippets, losing setup/teardown diagnostics.
# The summary's snippets are not used: Chromium matches their names by prefix.
exec env -u GTEST_TOTAL_SHARDS -u GTEST_SHARD_INDEX -u CHROMIUM_TEST_LAUNCHER_BOT_MODE "$1" \
  --ozone-platform=headless --test-launcher-jobs=1 --test-launcher-retry-limit=0 \
  --test-launcher-total-shards=1 --test-launcher-shard-index=0 \
  --test-launcher-summary-output="$3" --gtest_filter="$2"
