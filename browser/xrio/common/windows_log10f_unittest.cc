// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/windows_log10f.h"

#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

float CorrectlyRounded(float value) {
  return static_cast<float>(std::log10(static_cast<double>(value)));
}

// A magnitude from an analyser's frequency data whose exact logarithm lies
// 0.0004 of a unit in the last place from a tie. Chrome on Windows rounds it
// one way, as the hash of its frequency data shows, and a correctly rounded
// log10f the other.
TEST(WindowsLog10fTest, RoundsAsChromeOnWindowsNearATie) {
  const float magnitude = std::bit_cast<float>(0x317ec241u);

  EXPECT_EQ(Bits(WindowsLog10f(magnitude)), 0xc106e52cu);
  EXPECT_EQ(Bits(CorrectlyRounded(magnitude)), 0xc106e52du);
}

TEST(WindowsLog10fTest, GivesPowersOfTenExactly) {
  EXPECT_EQ(WindowsLog10f(0.1f), -1.0f);
  EXPECT_EQ(Bits(WindowsLog10f(1.0f)), Bits(0.0f));
  EXPECT_EQ(WindowsLog10f(10.0f), 1.0f);
  EXPECT_EQ(WindowsLog10f(100.0f), 2.0f);
  EXPECT_EQ(WindowsLog10f(1000.0f), 3.0f);
}

TEST(WindowsLog10fTest, HandlesValuesWithoutAFiniteLogarithm) {
  constexpr float kInfinity = std::numeric_limits<float>::infinity();

  EXPECT_EQ(WindowsLog10f(0.0f), -kInfinity);
  EXPECT_EQ(WindowsLog10f(-0.0f), -kInfinity);
  EXPECT_EQ(WindowsLog10f(kInfinity), kInfinity);
  EXPECT_TRUE(std::isnan(WindowsLog10f(-1.0f)));
  EXPECT_TRUE(std::isnan(WindowsLog10f(-kInfinity)));
  EXPECT_TRUE(
      std::isnan(WindowsLog10f(std::numeric_limits<float>::quiet_NaN())));
}

// Subnormals, values near one and the rest each take their own path, and
// each stays within one unit in the last place of the correctly rounded
// result.
TEST(WindowsLog10fTest, StaysWithinOneUnitOfTheCorrectlyRoundedResult) {
  int differences = 0;
  for (uint32_t bits = 1; bits < 0x7f800000u; bits += 7919) {
    const float value = std::bit_cast<float>(bits);
    const int32_t units = std::bit_cast<int32_t>(WindowsLog10f(value)) -
                          std::bit_cast<int32_t>(CorrectlyRounded(value));
    ASSERT_LE(std::abs(units), 1) << value;
    differences += units != 0;
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
