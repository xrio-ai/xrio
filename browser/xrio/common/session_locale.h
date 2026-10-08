// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_LOCALE_H_
#define XRIO_COMMON_SESSION_LOCALE_H_

#include <optional>
#include <string>

#include "base/command_line.h"

namespace xrio {

inline constexpr char kSessionLocaleSwitch[] = "session-locale";

// Reads the assigned locale only in its renderer; absence keeps native startup.
inline std::optional<std::string> GetSessionLocale() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (!command_line.HasSwitch(kSessionLocaleSwitch)) {
    return std::nullopt;
  }
  return command_line.GetSwitchValueASCII(kSessionLocaleSwitch);
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_LOCALE_H_
