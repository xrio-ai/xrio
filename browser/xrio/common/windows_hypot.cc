// SPDX-License-Identifier: AGPL-3.0-only
#include <cmath>

#include "xrio/common/windows_math.h"

namespace xrio {

// The system's own until the port lands.
double WindowsHypot(double x, double y) {
  return std::hypot(x, y);
}

}  // namespace xrio
