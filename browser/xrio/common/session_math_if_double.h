// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_MATH_IF_DOUBLE_H_
#define XRIO_COMMON_SESSION_MATH_IF_DOUBLE_H_

#include <cmath>
#include <concepts>

#include "xrio/common/session_math.h"

namespace xrio {

// For code templated on its floating type, as CSS math is: a double computes
// with the Session's library (session_math.h), since a page can read the
// result exactly; a float, whose results reach a page only after layout
// rounds them, with the system's, as before.
#define XRIO_SESSION_MATH_IF_DOUBLE(name, std_name) \
  template <std::floating_point T>                  \
  T Session##name##IfDouble(T x) {                  \
    if constexpr (std::same_as<T, double>) {        \
      return SessionMath().std_name(x);             \
    } else {                                        \
      return std::std_name(x);                      \
    }                                               \
  }
#define XRIO_SESSION_MATH_IF_DOUBLE2(name, std_name) \
  template <std::floating_point T>                   \
  T Session##name##IfDouble(T x, T y) {              \
    if constexpr (std::same_as<T, double>) {         \
      return SessionMath().std_name(x, y);           \
    } else {                                         \
      return std::std_name(x, y);                    \
    }                                                \
  }

XRIO_SESSION_MATH_IF_DOUBLE(Log, log)
XRIO_SESSION_MATH_IF_DOUBLE(Log2, log2)
XRIO_SESSION_MATH_IF_DOUBLE(Tan, tan)
XRIO_SESSION_MATH_IF_DOUBLE(Asin, asin)
XRIO_SESSION_MATH_IF_DOUBLE(Acos, acos)
XRIO_SESSION_MATH_IF_DOUBLE(Atan, atan)
XRIO_SESSION_MATH_IF_DOUBLE2(Pow, pow)
XRIO_SESSION_MATH_IF_DOUBLE2(Hypot, hypot)
XRIO_SESSION_MATH_IF_DOUBLE2(Atan2, atan2)

#undef XRIO_SESSION_MATH_IF_DOUBLE
#undef XRIO_SESSION_MATH_IF_DOUBLE2

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MATH_IF_DOUBLE_H_
