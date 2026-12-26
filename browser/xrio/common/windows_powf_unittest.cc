// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>

#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

constexpr float kInfinity = std::numeric_limits<float>::infinity();

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

// Results Chrome on Windows gives where glibc's powf rounds the other way:
// the first where glibc's is the correctly rounded one, the second where
// Chrome on Windows' is.
TEST(WindowsMathPowfTest, GivesChromeOnWindowsResults) {
  EXPECT_EQ(Bits(WindowsPowf(0x1.7235fap+2f, -0x1.f158p+2f)),
            Bits(0x1.4012b6p-20f));
  EXPECT_EQ(Bits(WindowsPowf(0x1.edd0f8p+1f, -0x1.03608p-2f)),
            Bits(0x1.6bb414p-1f));
  EXPECT_EQ(Bits(WindowsPowf(0x1.212a5p+1f, 0x1.0feccep+3f)),
            Bits(0x1.fcdc2p+9f));
}

// One result for each step where the port departs from AMD's file: the
// exponential's polynomial, the u^7 term near one, and m log(2) + log(2 F)
// rounded twice. Each is what Chrome on Windows gives, and the port with that
// one step as AMD's file has it would be a unit in the last place off.
TEST(WindowsMathPowfTest, GivesChromeOnWindowsResultsWhereThePortDeparts) {
  EXPECT_EQ(Bits(WindowsPowf(0x1.f33bp+2f, -0x1.8741bap+2f)),
            Bits(0x1.d7fc48p-19f));
  EXPECT_EQ(Bits(WindowsPowf(0x1.e8b18ep-1f, 0x1.548p+10f)),
            Bits(0x1.5ee9b4p-92f));
  EXPECT_EQ(Bits(WindowsPowf(0x1.ce2cb4p+72f, -0x1.205354p+0f)),
            Bits(0x1.ee0efep-83f));
}

// At the bottom of the range, Chrome on Windows gives 0 where the exact power
// rounds to the smallest subnormal.
TEST(WindowsMathPowfTest, FlushesAsChromeOnWindowsAtTheBottomOfTheRange) {
  EXPECT_EQ(Bits(WindowsPowf(0x1.1344b2p-3f, 0x1.9e6894p+5f)), Bits(0.0f));
}

TEST(WindowsMathPowfTest, GivesExactPowersExactly) {
  EXPECT_EQ(WindowsPowf(2.0f, 10.0f), 1024.0f);
  EXPECT_EQ(WindowsPowf(-2.0f, 3.0f), -8.0f);
  EXPECT_EQ(WindowsPowf(9.0f, 0.5f), 3.0f);
  EXPECT_EQ(WindowsPowf(2.0f, -149.0f), Float(1));
}

TEST(WindowsMathPowfTest, HandlesZerosInfinitiesAndOne) {
  EXPECT_EQ(Bits(WindowsPowf(-0.0f, 3.0f)), Bits(-0.0f));
  EXPECT_EQ(WindowsPowf(0.0f, -1.0f), kInfinity);
  EXPECT_EQ(WindowsPowf(-0.0f, -3.0f), -kInfinity);
  EXPECT_EQ(WindowsPowf(kInfinity, -1.0f), 0.0f);
  EXPECT_EQ(WindowsPowf(0.5f, kInfinity), 0.0f);
  EXPECT_EQ(WindowsPowf(-1.0f, kInfinity), 1.0f);
  EXPECT_EQ(WindowsPowf(2.0f, 128.0f), kInfinity);
}

// NaNs come back as Chrome on Windows returns them, sign and payload
// included.
TEST(WindowsMathPowfTest, GivesChromeOnWindowsNaNs) {
  // A negative base with a non-integer exponent: the negative default NaN.
  EXPECT_EQ(Bits(WindowsPowf(-2.0f, 0.5f)), 0xffc00000u);
  // A NaN base comes back quiet, with its sign and payload, and wins over a
  // NaN exponent unless it is the default NaN.
  EXPECT_EQ(Bits(WindowsPowf(Float(0xffd54321u), 2.0f)), 0xffd54321u);
  EXPECT_EQ(Bits(WindowsPowf(Float(0x7f800001u), Float(0x7fc12345u))),
            0x7fc00001u);
  EXPECT_EQ(Bits(WindowsPowf(Float(0xffc00000u), Float(0x7fc12345u))),
            0x7fc12345u);
  // A zero exponent gives 1 for a quiet NaN base, and a signaling one back
  // quiet and positive.
  EXPECT_EQ(WindowsPowf(Float(0x7fc12345u), 0.0f), 1.0f);
  EXPECT_EQ(Bits(WindowsPowf(Float(0xff812345u), -0.0f)), 0x7fc12345u);
  // An exponent of 1 gives a signaling NaN base back quiet.
  EXPECT_EQ(Bits(WindowsPowf(Float(0xff812345u), 1.0f)), 0xffc12345u);
  // A base of 1: 1 for a quiet NaN exponent, 1 with the quiet bit set for a
  // signaling one.
  EXPECT_EQ(WindowsPowf(1.0f, Float(0x7fc12345u)), 1.0f);
  EXPECT_EQ(Bits(WindowsPowf(1.0f, Float(0x7f800001u))), 0x3fc00000u);
}

// Over a sweep of nine positive bases and exponents from -60 to 60, every
// normal finite result stays within one unit in the last place of the
// system's powf.
TEST(WindowsMathPowfTest, StaysWithinOneUnitOfTheSystemsPowf) {
  const float bases[] = {1e-30f, 1e-5f, 0.3f, 0.99999f, 1.00001f,
                         1.7f,   3.14159f, 1e5f, 1e30f};
  for (float base : bases) {
    for (float exponent = -60.0f; exponent <= 60.0f; exponent += 0.37f) {
      const float expected = std::pow(base, exponent);
      if (expected < 0x1p-126f || std::isinf(expected)) {
        continue;
      }
      const int32_t units =
          static_cast<int32_t>(Bits(WindowsPowf(base, exponent))) -
          static_cast<int32_t>(Bits(expected));
      ASSERT_LE(std::abs(units), 1) << base << " ^ " << exponent;
    }
  }
}

}  // namespace
}  // namespace xrio
