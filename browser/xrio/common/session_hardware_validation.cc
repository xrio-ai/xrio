// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_hardware_validation.h"

#include <algorithm>

namespace xrio {

double DesktopDeviceMemory(uint64_t physical_memory) {
  const uint64_t mib = physical_memory / (1024 * 1024);
  uint64_t lower = 1;
  while (lower <= mib / 2) {
    lower *= 2;
  }
  const uint64_t upper = lower * 2;
  const uint64_t nearer = mib - lower <= upper - mib ? lower : upper;
  return std::clamp(static_cast<double>(nearer) / 1024, 2.0, 32.0);
}

}  // namespace xrio
