// SPDX-License-Identifier: AGPL-3.0-only
#include <cmath>

#include "xrio/common/windows_math.h"

namespace xrio {

// The system's own until the port lands.
double WindowsPow(double base, double exponent) {
  return std::pow(base, exponent);
}

}  // namespace xrio
