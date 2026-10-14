// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_PLATFORM_H_
#define XRIO_COMMON_SESSION_PLATFORM_H_

#include <optional>
#include <string>

#include "base/command_line.h"

namespace xrio {

inline constexpr char kSessionPlatformSwitch[] = "session-platform";
inline constexpr char kWindowsNavigatorPlatform[] = "Win32";
inline constexpr char kMacNavigatorPlatform[] = "MacIntel";
inline constexpr char kLinuxNavigatorPlatform[] = "Linux x86_64";

// Only a renderer owned by the assigned BrowserContext receives this default.
inline std::optional<std::string> GetSessionPlatform() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.GetSwitchValueASCII("type") != "renderer") {
    return std::nullopt;
  }
  const auto platform =
      command_line.GetSwitchValueASCII(kSessionPlatformSwitch);
  if (platform == kWindowsNavigatorPlatform ||
      platform == kMacNavigatorPlatform || platform == kLinuxNavigatorPlatform) {
    return platform;
  }
  return std::nullopt;
}

// Whether this process is a renderer of a Session that presents Windows.
inline bool IsWindowsSessionRenderer() {
  return GetSessionPlatform() == kWindowsNavigatorPlatform;
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_PLATFORM_H_
