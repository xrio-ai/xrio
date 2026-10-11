// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_FIELD_TRIALS_H_
#define XRIO_COMMON_SESSION_FIELD_TRIALS_H_

#include <optional>

#include "base/command_line.h"
#include "base/strings/string_number_conversions.h"

namespace xrio {

inline constexpr char kSessionUnloadBucketSwitch[] = "session-unload-bucket";
inline constexpr char kSessionUnloadRolloutPercentSwitch[] =
    "session-unload-rollout-percent";

namespace internal {
// Feature parameters are process-wide, and the browser process serves every
// Session, so only a renderer, which belongs to one BrowserContext, reads
// these.
inline std::optional<int> RendererFieldTrialSwitch(const char* name) {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.GetSwitchValueASCII("type") != "renderer") {
    return std::nullopt;
  }
  int value = 0;
  if (base::StringToInt(command_line.GetSwitchValueASCII(name), &value)) {
    return value;
  }
  return std::nullopt;
}
}  // namespace internal

// Chrome fixes the bucket per installation, so each Session uses its
// Persona's. Without one, the process-wide parameter stands.
inline int SessionUnloadBucket(int native_value) {
  return internal::RendererFieldTrialSwitch(kSessionUnloadBucketSwitch)
      .value_or(native_value);
}

// The share of other hosts on which the Session denies `unload` handlers.
inline int SessionUnloadRolloutPercent(int native_value) {
  return internal::RendererFieldTrialSwitch(kSessionUnloadRolloutPercentSwitch)
      .value_or(native_value);
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_FIELD_TRIALS_H_
