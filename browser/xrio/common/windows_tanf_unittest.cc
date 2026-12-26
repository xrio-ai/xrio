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

float DoubleTanInFloat(float value) {
  return static_cast<float>(std::tan(static_cast<double>(value)));
}

struct Case {
  uint32_t input;
  uint32_t result;
};

// Windows' results on a processor with FMA3, as bits: zeros and subnormals,
// each side of every cut between paths (2^-27, 2^-13, pi/4, and 3373259264,
// from which it reduces through the bits of 2/pi), multiples of pi/2, and large
// values up to the largest float, with their negatives.
TEST(WindowsMathTanfTest, GivesWindowsResultsOnEveryPath) {
  constexpr Case kCases[] = {
      {0x00000000u, 0x00000000u},
      {0x80000000u, 0x80000000u},
      {0x00000001u, 0x00000001u},
      {0x80000001u, 0x80000001u},
      {0x007fffffu, 0x007fffffu},
      {0x00800000u, 0x00800000u},
      {0x31ffffffu, 0x31ffffffu},
      {0x32000000u, 0x32000000u},
      {0xb2000000u, 0xb2000000u},
      {0x38ffffffu, 0x38ffffffu},
      {0x39000000u, 0x39000000u},
      {0xb9000000u, 0xb9000000u},
      {0x3b800000u, 0x3b80002bu},
      {0x3bffffffu, 0x3c0000aau},
      {0x3c000000u, 0x3c0000abu},
      {0xbc000000u, 0xbc0000abu},
      {0x3f000000u, 0x3f0bda7bu},
      {0x3f490fdau, 0x3f7fffffu},
      {0x3f490fdbu, 0x3f800000u},
      {0xbf490fdbu, 0xbf800000u},
      {0x3f800000u, 0x3fc75923u},
      {0x3fc90fdbu, 0xcbae8a4au},
      {0x40490fdbu, 0x33bbbd2eu},
      {0xc0490fdbu, 0xb3bbbd2eu},
      {0x40c90fdbu, 0x343bbd2eu},
      {0x41200000u, 0x3f25fafau},
      {0x42c80000u, 0xbf1653a7u},
      {0x447a0000u, 0x3fbc3395u},
      {0x49742400u, 0xbebf4bb4u},
      {0xc9742400u, 0x3ebf4bb4u},
      {0x4b800000u, 0xbf9f5141u},
      {0x4b800001u, 0x3fff494eu},
      {0x4e0c3a00u, 0x3d222550u},
      {0x4e7fffffu, 0x406e00bdu},
      {0x4e800000u, 0xbf48e1e1u},
      {0xce800000u, 0x3f48e1e1u},
      {0x4e800001u, 0xc11f369eu},
      {0x4f490fd9u, 0xbe9da416u},
      {0x4f490fdau, 0x4035cd59u},
      {0xcf490fdau, 0xc035cd59u},
      {0x4f490fdbu, 0xbecb7b41u},
      {0x501502f9u, 0xbf0ef000u},
      {0x60ad78ecu, 0x3f5ed890u},
      {0x7149f2cau, 0x3fa5943bu},
      {0x7f7fffffu, 0xbf1c9ecau},
      {0xff7fffffu, 0x3f1c9ecau},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsTanf(Float(c.input))), c.result)
        << std::hex << "input 0x" << c.input;
  }
}

// The floats nearest a multiple of pi/2, where the reduction loses the most
// bits to cancellation, below 3373259264 and above it.
TEST(WindowsMathTanfTest, ReducesTheFloatsNearestAMultipleOfHalfPi) {
  constexpr Case kCases[] = {
      {0x437ce5f1u, 0xcd63d737u},
      {0x43fce5f1u, 0x320fd1deu},
      {0x4c2332e9u, 0xcca2d439u},
      {0x6f79be45u, 0xce13a60eu},
      {0x50a3e87fu, 0xcdeceba8u},
      {0x6ff9be45u, 0x315deea9u},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsTanf(Float(c.input))), c.result)
        << std::hex << "input 0x" << c.input;
  }
}

// Windows rounds these the other way from the correctly rounded result:
// a value below pi/4 by the rational function, one
// past pi/4 reduced by Cody and Waite's method, and one past 3373259264
// through the bits of 2/pi.
TEST(WindowsMathTanfTest, RoundsAsWindowsWhereTheCorrectlyRoundedResultDiffers) {
  struct HardCase {
    uint32_t input;
    uint32_t windows;
    uint32_t correctly_rounded;
  };
  constexpr HardCase kCases[] = {
      {0x3f07d1dau, 0x3f162eb9u, 0x3f162ebau},
      {0x3f95f3b8u, 0x4017abfau, 0x4017abfbu},
      {0x686a2769u, 0x3f3163b5u, 0x3f3163b6u},
  };
  for (const HardCase& c : kCases) {
    EXPECT_EQ(Bits(WindowsTanf(Float(c.input))), c.windows)
        << std::hex << "input 0x" << c.input;
    EXPECT_EQ(Bits(DoubleTanInFloat(Float(c.input))), c.correctly_rounded)
        << std::hex << "input 0x" << c.input;
  }
}

TEST(WindowsMathTanfTest, HandlesValuesWithoutAFiniteTangent) {
  constexpr float kInfinity = std::numeric_limits<float>::infinity();

  // Infinity gives the default NaN, with its sign set.
  EXPECT_EQ(Bits(WindowsTanf(kInfinity)), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsTanf(-kInfinity)), 0xffc00000u);
  // A quiet NaN comes back with its sign and payload.
  EXPECT_EQ(Bits(WindowsTanf(Float(0x7fc00000u))), 0x7fc00000u);
  EXPECT_EQ(Bits(WindowsTanf(Float(0x7fc1375eu))), 0x7fc1375eu);
  EXPECT_EQ(Bits(WindowsTanf(Float(0xffed9235u))), 0xffed9235u);
  // A signalling NaN comes back quiet, as the source's special case makes it.
  EXPECT_EQ(Bits(WindowsTanf(Float(0x7f800001u))), 0x7fc00001u);
  EXPECT_EQ(Bits(WindowsTanf(Float(0xffa00000u))), 0xffe00000u);
}

// Every path stays within one unit in the last place of the system's double
// tan rounded to float.
TEST(WindowsMathTanfTest, StaysWithinOneUnitOfTheDoubleResultInFloat) {
  int differences = 0;
  for (uint32_t bits = 0; bits < 0x7f800000u; bits += 7919) {
    for (const uint32_t sign : {0u, 0x80000000u}) {
      const float value = Float(bits | sign);
      const int64_t units =
          int64_t{std::bit_cast<int32_t>(WindowsTanf(value))} -
          std::bit_cast<int32_t>(DoubleTanInFloat(value));
      ASSERT_LE(std::llabs(units), 1) << value;
      differences += units != 0;
    }
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
