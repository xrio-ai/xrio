// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/windows_math.h"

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

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

float DoubleCosInFloat(float value) {
  return static_cast<float>(std::cos(static_cast<double>(value)));
}

struct Case {
  uint32_t input;
  uint32_t result;
};

// Windows' results on a processor with FMA3, as bits: zeros and subnormals,
// each side of every cut between paths (2^-13, 2^-7, pi/4, and 3373259520, from
// which it reduces through the bits of 2/pi), multiples of pi/2, and large
// values up to the largest float, with their negatives.
TEST(WindowsMathCosfTest, GivesWindowsResultsOnEveryPath) {
  constexpr Case kCases[] = {
      {0x00000000u, 0x3f800000u},
      {0x80000000u, 0x3f800000u},
      {0x00000001u, 0x3f800000u},
      {0x80000001u, 0x3f800000u},
      {0x007fffffu, 0x3f800000u},
      {0x00800000u, 0x3f800000u},
      {0x38ffffffu, 0x3f800000u},
      {0x39000000u, 0x3f800000u},
      {0xb9000000u, 0x3f800000u},
      {0x3b800000u, 0x3f7fff80u},
      {0x3bffffffu, 0x3f7ffe00u},
      {0x3c000000u, 0x3f7ffe00u},
      {0xbc000000u, 0x3f7ffe00u},
      {0x3f000000u, 0x3f60a940u},
      {0x3f490fdau, 0x3f3504f4u},
      {0x3f490fdbu, 0x3f3504f3u},
      {0xbf490fdbu, 0x3f3504f3u},
      {0x3f800000u, 0x3f0a5140u},
      {0x3fc90fdbu, 0xb33bbd2eu},
      {0x40490fdbu, 0xbf800000u},
      {0xc0490fdbu, 0xbf800000u},
      {0x40c90fdbu, 0x3f800000u},
      {0x41200000u, 0xbf56cd64u},
      {0x42c80000u, 0x3f5cc0eeu},
      {0x447a0000u, 0x3f0ff813u},
      {0x49742400u, 0x3f6fcefdu},
      {0xc9742400u, 0x3f6fcefdu},
      {0x4b800000u, 0x3f2056b4u},
      {0x4b800001u, 0x3ee57c2au},
      {0x4e0c3a00u, 0xbf7fccb6u},
      {0x4e7fffffu, 0xbe84f4b6u},
      {0x4e800000u, 0x3f4965a3u},
      {0xce800000u, 0x3f4965a3u},
      {0x4e800001u, 0xbdccc7ccu},
      {0x4f490fdau, 0x3eaa0353u},
      {0x4f490fdbu, 0x3f6de695u},
      {0xcf490fdbu, 0x3f6de695u},
      {0x4f490fdcu, 0xbecfe0c4u},
      {0x501502f9u, 0x3f5f84c5u},
      {0x60ad78ecu, 0x3f411723u},
      {0x7149f2cau, 0xbf1c9222u},
      {0x7f7fffffu, 0x3f5a5f96u},
      {0xff7fffffu, 0x3f5a5f96u},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsCosf(Float(c.input))), c.result)
        << std::hex << "input 0x" << c.input;
  }
}

// The floats nearest a multiple of pi/2, where the reduction loses the most
// bits to cancellation, below 3373259520 and above it.
TEST(WindowsMathCosfTest, ReducesTheFloatsNearestAMultipleOfHalfPi) {
  constexpr Case kCases[] = {
      {0x437ce5f1u, 0xb18fd1deu},
      {0x43fce5f1u, 0xbf800000u},
      {0x4c2332e9u, 0x32493de6u},
      {0x6f79be45u, 0xb0ddeea9u},
      {0x50a3e87fu, 0xb10a4ed8u},
      {0x6ff9be45u, 0xbf800000u},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsCosf(Float(c.input))), c.result)
        << std::hex << "input 0x" << c.input;
  }
}

// Windows rounds these the other way from the correctly rounded result:
// a value below 2^-7 by 1 - x^2 / 2, one past pi/4
// reduced by Cody and Waite's method, and one past 3373259520 through the
// bits of 2/pi.
TEST(WindowsMathCosfTest, RoundsAsWindowsWhereTheCorrectlyRoundedResultDiffers) {
  struct HardCase {
    uint32_t input;
    uint32_t windows;
    uint32_t correctly_rounded;
  };
  constexpr HardCase kCases[] = {
      {0x3b918c1au, 0x3f7fff5au, 0x3f7fff5bu},
      {0x46e40aadu, 0xbf3241b1u, 0xbf3241b0u},
      {0x52aa3098u, 0xbf0489efu, 0xbf0489eeu},
  };
  for (const HardCase& c : kCases) {
    EXPECT_EQ(Bits(WindowsCosf(Float(c.input))), c.windows)
        << std::hex << "input 0x" << c.input;
    EXPECT_EQ(Bits(DoubleCosInFloat(Float(c.input))), c.correctly_rounded)
        << std::hex << "input 0x" << c.input;
  }
}

TEST(WindowsMathCosfTest, HandlesValuesWithoutAFiniteCosine) {
  constexpr float kInfinity = std::numeric_limits<float>::infinity();

  // Infinity gives the default NaN, with its sign set.
  EXPECT_EQ(Bits(WindowsCosf(kInfinity)), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsCosf(-kInfinity)), 0xffc00000u);
  // A quiet NaN comes back with its sign and payload.
  EXPECT_EQ(Bits(WindowsCosf(Float(0x7fc00000u))), 0x7fc00000u);
  EXPECT_EQ(Bits(WindowsCosf(Float(0x7fc1375eu))), 0x7fc1375eu);
  EXPECT_EQ(Bits(WindowsCosf(Float(0xffed9235u))), 0xffed9235u);
  // A signalling NaN comes back quiet, as the source's special case makes it.
  EXPECT_EQ(Bits(WindowsCosf(Float(0x7f800001u))), 0x7fc00001u);
  EXPECT_EQ(Bits(WindowsCosf(Float(0xffa00000u))), 0xffe00000u);
}

// Every path stays within one unit in the last place of the system's double
// cos rounded to float.
TEST(WindowsMathCosfTest, StaysWithinOneUnitOfTheDoubleResultInFloat) {
  int differences = 0;
  for (uint32_t bits = 0; bits < 0x7f800000u; bits += 7919) {
    for (const uint32_t sign : {0u, 0x80000000u}) {
      const float value = Float(bits | sign);
      const int64_t units =
          int64_t{std::bit_cast<int32_t>(WindowsCosf(value))} -
          std::bit_cast<int32_t>(DoubleCosInFloat(value));
      ASSERT_LE(std::llabs(units), 1) << value;
      differences += units != 0;
    }
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
