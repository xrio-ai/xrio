// SPDX-License-Identifier: AGPL-3.0-only
#include <cmath>

#include "xrio/common/windows_math.h"

namespace xrio {

// The system's own until the port lands.
double WindowsAtan2(double y, double x) {
  return std::atan2(y, x);
}

}  // namespace xrio
