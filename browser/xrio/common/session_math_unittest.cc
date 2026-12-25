// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_math.h"

#include <bit>
#include <cmath>
#include <cstdint>
#include <limits>

#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

// Tie inputs and special values, where libraries differ if anywhere.
constexpr double kDoubles[] = {4.249,
                               6.443,
                               0.5,
                               -0.75,
                               1e-310,
                               1e300,
                               0.0,
                               -0.0,
                               std::numeric_limits<double>::infinity(),
                               std::numeric_limits<double>::quiet_NaN()};
constexpr float kFloats[] = {4.249f,
                             6.443f,
                             0.5f,
                             -0.75f,
                             1e-40f,
                             1e30f,
                             0.0f,
                             -0.0f,
                             std::numeric_limits<float>::infinity(),
                             std::numeric_limits<float>::quiet_NaN()};

// Bits, so that NaN payloads and the sign of zero count.
uint64_t Bits(double x) {
  return std::bit_cast<uint64_t>(x);
}
uint32_t Bits(float x) {
  return std::bit_cast<uint32_t>(x);
}

// Hides an input from the compiler, which would otherwise fold a call with a
// constant argument by its own library rather than the one under test.
template <typename T>
T Opaque(T x) {
  volatile T hidden = x;
  return hidden;
}

TEST(WindowsMathSwitchboardTest, ComputesWithTheSystemsLibrary) {
  EXPECT_NE(&SessionMathFunctionsOf(SessionMathLibrary::kSystem),
            &SessionMathFunctionsOf(SessionMathLibrary::kWindows));
  EXPECT_EQ(&SessionMath(),
            &SessionMathFunctionsOf(SessionMathLibrary::kSystem));
}

// Windows' table holds every Windows function, whatever each returns.
TEST(WindowsMathSwitchboardTest, WindowsTableHoldsEachWindowsFunction) {
  const SessionMathFunctions& windows =
      SessionMathFunctionsOf(SessionMathLibrary::kWindows);
  EXPECT_EQ(windows.log, &WindowsLog);
  EXPECT_EQ(windows.log2, &WindowsLog2);
  EXPECT_EQ(windows.exp, &WindowsExp);
  EXPECT_EQ(windows.pow, &WindowsPow);
  EXPECT_EQ(windows.hypot, &WindowsHypot);
  EXPECT_EQ(windows.sin, &WindowsSin);
  EXPECT_EQ(windows.cos, &WindowsCos);
  EXPECT_EQ(windows.tan, &WindowsTan);
  EXPECT_EQ(windows.asin, &WindowsAsin);
  EXPECT_EQ(windows.acos, &WindowsAcos);
  EXPECT_EQ(windows.atan, &WindowsAtan);
  EXPECT_EQ(windows.atan2, &WindowsAtan2);
  EXPECT_EQ(windows.log2f, &WindowsLog2f);
  EXPECT_EQ(windows.exp2f, &WindowsExp2f);
  EXPECT_EQ(windows.powf, &WindowsPowf);
  EXPECT_EQ(windows.hypotf, &WindowsHypotf);
  EXPECT_EQ(windows.sinf, &WindowsSinf);
  EXPECT_EQ(windows.cosf, &WindowsCosf);
  EXPECT_EQ(windows.tanf, &WindowsTanf);
  EXPECT_EQ(windows.acosf, &WindowsAcosf);
  EXPECT_EQ(windows.atan2f, &WindowsAtan2f);
}

// Each function of each table: the system's must give std's result exactly,
// and Windows' its Windows function's.
#define EXPECT_UNARY(name, windows, system, inputs)                         \
  for (auto input : inputs) {                                               \
    auto x = Opaque(input);                                                 \
    EXPECT_EQ(                                                              \
        Bits(SessionMathFunctionsOf(SessionMathLibrary::kSystem).name(x)),  \
        Bits(system(x)))                                                    \
        << #name << "(" << x << ")";                                        \
    EXPECT_EQ(                                                              \
        Bits(SessionMathFunctionsOf(SessionMathLibrary::kWindows).name(x)), \
        Bits(windows(x)))                                                   \
        << #name << "(" << x << ")";                                        \
  }

#define EXPECT_BINARY(name, windows, system, inputs)                           \
  for (auto first : inputs) {                                                  \
    for (auto second : inputs) {                                               \
      auto x = Opaque(first);                                                  \
      auto y = Opaque(second);                                                 \
      EXPECT_EQ(                                                               \
          Bits(                                                                \
              SessionMathFunctionsOf(SessionMathLibrary::kSystem).name(x, y)), \
          Bits(system(x, y)))                                                  \
          << #name << "(" << x << ", " << y << ")";                            \
      EXPECT_EQ(Bits(SessionMathFunctionsOf(SessionMathLibrary::kWindows)      \
                         .name(x, y)),                                         \
                Bits(windows(x, y)))                                           \
          << #name << "(" << x << ", " << y << ")";                            \
    }                                                                          \
  }

TEST(WindowsMathSwitchboardTest, RoutesEachDoubleFunction) {
  EXPECT_UNARY(log, WindowsLog, std::log, kDoubles);
  EXPECT_UNARY(log2, WindowsLog2, std::log2, kDoubles);
  EXPECT_UNARY(exp, WindowsExp, std::exp, kDoubles);
  EXPECT_BINARY(pow, WindowsPow, std::pow, kDoubles);
  EXPECT_BINARY(hypot, WindowsHypot, std::hypot, kDoubles);
  EXPECT_UNARY(sin, WindowsSin, std::sin, kDoubles);
  EXPECT_UNARY(cos, WindowsCos, std::cos, kDoubles);
  EXPECT_UNARY(tan, WindowsTan, std::tan, kDoubles);
  EXPECT_UNARY(asin, WindowsAsin, std::asin, kDoubles);
  EXPECT_UNARY(acos, WindowsAcos, std::acos, kDoubles);
  EXPECT_UNARY(atan, WindowsAtan, std::atan, kDoubles);
  EXPECT_BINARY(atan2, WindowsAtan2, std::atan2, kDoubles);
}

TEST(WindowsMathSwitchboardTest, RoutesEachFloatFunction) {
  EXPECT_UNARY(log2f, WindowsLog2f, std::log2, kFloats);
  EXPECT_UNARY(exp2f, WindowsExp2f, std::exp2, kFloats);
  EXPECT_BINARY(powf, WindowsPowf, std::pow, kFloats);
  EXPECT_BINARY(hypotf, WindowsHypotf, std::hypot, kFloats);
  EXPECT_UNARY(sinf, WindowsSinf, std::sin, kFloats);
  EXPECT_UNARY(cosf, WindowsCosf, std::cos, kFloats);
  EXPECT_UNARY(tanf, WindowsTanf, std::tan, kFloats);
  EXPECT_UNARY(acosf, WindowsAcosf, std::acos, kFloats);
  EXPECT_BINARY(atan2f, WindowsAtan2f, std::atan2, kFloats);
}

#undef EXPECT_UNARY
#undef EXPECT_BINARY

}  // namespace
}  // namespace xrio
