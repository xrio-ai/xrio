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

float DoubleSinInFloat(float value) {
  return static_cast<float>(std::sin(static_cast<double>(value)));
}

struct Case {
  uint32_t input;
  uint32_t result;
};

// Windows' results on a processor with FMA3, as bits: zeros and subnormals,
// each side of every cut between paths (2^-13, 2^-7, pi/4, and 16779436, from
// which it reduces through the bits of 2/pi), multiples of pi/2, and large
// values up to the largest float, with their negatives.
TEST(WindowsMathSinfTest, GivesWindowsResultsOnEveryPath) {
  constexpr Case kCases[] = {
      {0x00000000u, 0x00000000u},
      {0x80000000u, 0x80000000u},
      {0x00000001u, 0x00000001u},
      {0x80000001u, 0x80000001u},
      {0x007fffffu, 0x007fffffu},
      {0x00800000u, 0x00800000u},
      {0x38ffffffu, 0x38ffffffu},
      {0x39000000u, 0x39000000u},
      {0xb9000000u, 0xb9000000u},
      {0x3b800000u, 0x3b7fffd5u},
      {0x3bffffffu, 0x3bffff54u},
      {0x3c000000u, 0x3bffff55u},
      {0xbc000000u, 0xbbffff55u},
      {0x3f000000u, 0x3ef57744u},
      {0x3f490fdau, 0x3f3504f3u},
      {0x3f490fdbu, 0x3f3504f3u},
      {0xbf490fdbu, 0xbf3504f3u},
      {0x3f800000u, 0x3f576aa4u},
      {0x3fc90fdbu, 0x3f800000u},
      {0x40490fdbu, 0xb3bbbd2eu},
      {0xc0490fdbu, 0x33bbbd2eu},
      {0x40c90fdbu, 0x343bbd2eu},
      {0x41200000u, 0xbf0b44f8u},
      {0x42c80000u, 0xbf01a12eu},
      {0x447a0000u, 0x3f53ae61u},
      {0x49742400u, 0xbeb33259u},
      {0xc9742400u, 0x3eb33259u},
      {0x4b800000u, 0xbf47917cu},
      {0x4b800001u, 0x3f64d864u},
      {0x4b800455u, 0xbf41bcbcu},
      {0x4b800456u, 0x3f68c866u},
      {0xcb800456u, 0xbf68c866u},
      {0x4b800457u, 0xb7d21873u},
      {0x4e0c3a00u, 0xbd2204d4u},
      {0x4e7fffffu, 0xbf7737c7u},
      {0x4e800000u, 0xbf1e091bu},
      {0xce800000u, 0x3f1e091bu},
      {0x4e800001u, 0x3f7eb78fu},
      {0x501502f9u, 0xbef99a64u},
      {0x60ad78ecu, 0x3f281569u},
      {0x7149f2cau, 0xbf4a89b0u},
      {0x7f7fffffu, 0xbf0599b3u},
      {0xff7fffffu, 0x3f0599b3u},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsSinf(Float(c.input))), c.result)
        << std::hex << "input 0x" << c.input;
  }
}

// The floats nearest a multiple of pi/2, where the reduction loses the most
// bits to cancellation, below 16779436 and above it.
TEST(WindowsMathSinfTest, ReducesTheFloatsNearestAMultipleOfHalfPi) {
  constexpr Case kCases[] = {
      {0x437ce5f1u, 0x3f800000u},
      {0x43fce5f1u, 0xb20fd1deu},
      {0x4c2332e9u, 0xbf800000u},
      {0x6f79be45u, 0x3f800000u},
      {0x50a3e87fu, 0x3f800000u},
      {0x6ff9be45u, 0xb15deea9u},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsSinf(Float(c.input))), c.result)
        << std::hex << "input 0x" << c.input;
  }
}

// Windows rounds these the other way from the correctly rounded result:
// a value below pi/4 by the polynomial, one past
// pi/4 reduced by Cody and Waite's method, and one past 16779436 through
// the bits of 2/pi.
TEST(WindowsMathSinfTest, RoundsAsWindowsWhereTheCorrectlyRoundedResultDiffers) {
  struct HardCase {
    uint32_t input;
    uint32_t windows;
    uint32_t correctly_rounded;
  };
  constexpr HardCase kCases[] = {
      {0x3f36fe88u, 0x3f27cdb4u, 0x3f27cdb3u},
      {0x42d43948u, 0xbf255d44u, 0xbf255d43u},
      {0x4ff04fa6u, 0x3f2cc229u, 0x3f2cc228u},
  };
  for (const HardCase& c : kCases) {
    EXPECT_EQ(Bits(WindowsSinf(Float(c.input))), c.windows)
        << std::hex << "input 0x" << c.input;
    EXPECT_EQ(Bits(DoubleSinInFloat(Float(c.input))), c.correctly_rounded)
        << std::hex << "input 0x" << c.input;
  }
}

TEST(WindowsMathSinfTest, HandlesValuesWithoutAFiniteSine) {
  constexpr float kInfinity = std::numeric_limits<float>::infinity();

  // Infinity gives the default NaN, with its sign set.
  EXPECT_EQ(Bits(WindowsSinf(kInfinity)), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsSinf(-kInfinity)), 0xffc00000u);
  // A quiet NaN comes back with its sign and payload.
  EXPECT_EQ(Bits(WindowsSinf(Float(0x7fc00000u))), 0x7fc00000u);
  EXPECT_EQ(Bits(WindowsSinf(Float(0x7fc1375eu))), 0x7fc1375eu);
  EXPECT_EQ(Bits(WindowsSinf(Float(0xffed9235u))), 0xffed9235u);
  // A signalling NaN comes back quiet, as the source's special case makes it.
  EXPECT_EQ(Bits(WindowsSinf(Float(0x7f800001u))), 0x7fc00001u);
  EXPECT_EQ(Bits(WindowsSinf(Float(0xffa00000u))), 0xffe00000u);
}

// Every path stays within one unit in the last place of the system's double
// sin rounded to float.
TEST(WindowsMathSinfTest, StaysWithinOneUnitOfTheDoubleResultInFloat) {
  int differences = 0;
  for (uint32_t bits = 0; bits < 0x7f800000u; bits += 7919) {
    for (const uint32_t sign : {0u, 0x80000000u}) {
      const float value = Float(bits | sign);
      const int64_t units =
          int64_t{std::bit_cast<int32_t>(WindowsSinf(value))} -
          std::bit_cast<int32_t>(DoubleSinInFloat(value));
      ASSERT_LE(std::llabs(units), 1) << value;
      differences += units != 0;
    }
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
