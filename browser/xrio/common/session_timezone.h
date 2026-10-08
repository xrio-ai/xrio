// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_TIMEZONE_H_
#define XRIO_COMMON_SESSION_TIMEZONE_H_

#include <optional>
#include <string>

#include "base/command_line.h"

namespace xrio {

inline constexpr char kSessionTimezoneSwitch[] = "session-timezone";

// Returns the assigned renderer zone; absence keeps Chromium's host monitor.
inline std::optional<std::string> GetSessionTimezone() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (!command_line.HasSwitch(kSessionTimezoneSwitch)) {
    return std::nullopt;
  }
  return command_line.GetSwitchValueASCII(kSessionTimezoneSwitch);
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_TIMEZONE_H_
