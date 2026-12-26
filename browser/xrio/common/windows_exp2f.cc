// SPDX-License-Identifier: AGPL-3.0-only
#include <cmath>

#include "xrio/common/windows_math.h"

namespace xrio {

// The system's own until the port lands.
float WindowsExp2f(float x) {
  return std::exp2(x);
}

}  // namespace xrio
