// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_HARDWARE_H_
#define XRIO_COMMON_SESSION_HARDWARE_H_

#include <cstdint>
#include <optional>

#include "base/command_line.h"
#include "base/strings/string_number_conversions.h"

namespace xrio {

inline constexpr char kSessionConcurrencySwitch[] = "session-concurrency";
inline constexpr char kSessionMemorySwitch[] = "session-memory";
inline constexpr char kSessionPhysicalMemorySwitch[] =
    "session-physical-memory";

namespace internal {
// The browser and utilities also use these native getters and isolate defaults.
inline std::optional<uint64_t> RendererHardwareSwitch(const char* name) {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.GetSwitchValueASCII("type") != "renderer") {
    return std::nullopt;
  }
  uint64_t value = 0;
  if (base::StringToUint64(command_line.GetSwitchValueASCII(name), &value)) {
    return value;
  }
  return std::nullopt;
}
}  // namespace internal

// Renderer arguments come from validated settings owned by its BrowserContext.
inline unsigned SessionHardwareConcurrency(unsigned native_value) {
  const auto assigned =
      internal::RendererHardwareSwitch(kSessionConcurrencySwitch);
  return assigned ? static_cast<unsigned>(*assigned) : native_value;
}

// Match reported memory with real V8 constraints instead of replacing a getter.
// A Persona that holds the memory its device reports sizes the heap from that
// amount, as V8 on the device does. Without it, use nominal capacity, because
// a bucket cannot identify a smaller device's exact physical memory.
inline uint64_t SessionPhysicalMemory(uint64_t native_value) {
  if (const auto reported =
          internal::RendererHardwareSwitch(kSessionPhysicalMemorySwitch)) {
    return *reported;
  }
  const auto assigned = internal::RendererHardwareSwitch(kSessionMemorySwitch);
  return assigned ? *assigned * 1024 * 1024 * 1024 : native_value;
}

// Browser defaults stay native; each renderer receives only its own bucket.
inline float SessionDeviceMemory(float native_value) {
  const auto assigned = internal::RendererHardwareSwitch(kSessionMemorySwitch);
  return assigned ? static_cast<float>(*assigned) : native_value;
}

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_HARDWARE_H_
