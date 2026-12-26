// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

float DoubleAcosInFloat(float value) {
  return static_cast<float>(std::acos(static_cast<double>(value)));
}

TEST(WindowsMathAcosfTest, GivesTheEndsAndTheMiddleExactly) {
  EXPECT_EQ(Bits(WindowsAcosf(1.0f)), Bits(0.0f));
  EXPECT_EQ(Bits(WindowsAcosf(-1.0f)), 0x40490fdbu);
  EXPECT_EQ(Bits(WindowsAcosf(0.0f)), 0x3fc90fdbu);
  EXPECT_EQ(Bits(WindowsAcosf(-0.0f)), 0x3fc90fdbu);
  // Below 2^-26 the result is pi / 2 rounded to float.
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x00000001))), 0x3fc90fdbu);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xb2000000))), 0x3fc90fdbu);
}

// Outside [-1, 1] Windows returns the indefinite NaN, and a NaN comes back
// quiet with its sign and payload, as Windows' table gives them.
TEST(WindowsMathAcosfTest, HandlesValuesOutsideItsDomain) {
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3f800001))), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbf800001))), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x7f800000))), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xff800000))), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x7fc00000))), 0x7fc00000u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xffed9235))), 0xffed9235u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x7f800001))), 0x7fc00001u);
}

// Windows fuses each multiply-add of the rational approximation, and 2 y u
// in 2 c + 2 y u. Unfused, the step named beside each row rounds it the other
// way.
TEST(WindowsMathAcosfTest, RoundsAsTheFusedMultiplyAddsDo) {
  // P's innermost step, p2 - p3 r.
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3eddfb43))), 0x3f8fa978u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbf062821))), 0x4007d554u);
  // P's next step.
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3ec9bd54))), 0x3f9538aeu);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbec0e729))), 0x3ffa8222u);
  // P's outermost step.
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbf002178))), 0x4006143bu);
  // Q, q0 - q1 r.
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3e1bd5b4))), 0x3fb581b1u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3e91abc4))), 0x3fa42251u);
  // 2 c + 2 y u.
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3f00b8bb))), 0x3f859fd0u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3f4e0dd3))), 0x3f22a27fu);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3f10023e))), 0x3f792d5fu);
}

// Windows rounds x u, and for negative x from -1/2 down y u, to float before
// it widens it to double. Multiplied in double, these round the other way.
TEST(WindowsMathAcosfTest, RoundsTheProductToFloatBeforeWideningIt) {
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3c86537e))), 0x3fc6f687u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbdede81d))), 0x3fd7f6fau);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbed06453))), 0x3ffeb7afu);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0x3ecbc6d9))), 0x3f94aab1u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbf07b9d7))), 0x40084b81u);
  EXPECT_EQ(Bits(WindowsAcosf(Float(0xbf1e63dc))), 0x400f39b7u);
}

// Inputs from each of the three ranges, near the cut at 1/2, and near 1, with
// Windows' results.
TEST(WindowsMathAcosfTest, GivesWindowsResults) {
  constexpr struct {
    uint32_t x;
    uint32_t result;
  } kCases[] = {
      {0x3e000000, 0x3fb9051d}, {0xbe000000, 0x3fd91a99},
      {0x3effffff, 0x3f860a92}, {0xbeffffff, 0x40060a92},
      {0x3f000000, 0x3f860a92}, {0xbf000000, 0x40060a92},
      {0x3f400000, 0x3f39051d}, {0xbf400000, 0x401ace94},
      {0x3f7fffff, 0x39b504f3}, {0xbf7fffff, 0x40490a32},
      {0x3f3504f3, 0x3f490fdb}, {0xbf3504f3, 0x4016cbe4},
      {0x3f5db3d7, 0x3f060a92}, {0xbf5db3d7, 0x40278d36},
      {0x3dcccccd, 0x3fbc3d91}, {0xbdcccccd, 0x3fd5e224},
      {0x3f19999a, 0x3f6d6338}, {0xbf19999a, 0x400db70d},
  };
  for (const auto& c : kCases) {
    EXPECT_EQ(Bits(WindowsAcosf(Float(c.x))), c.result) << std::hex << c.x;
  }
}

TEST(WindowsMathAcosfTest, StaysWithinOneUnitOfTheDoubleResultInFloat) {
  int differences = 0;
  for (uint32_t bits = 0; bits <= 0x3f800000u; bits += 7919) {
    for (const uint32_t sign : {0u, 0x80000000u}) {
      const float value = Float(bits | sign);
      const int32_t units = std::bit_cast<int32_t>(WindowsAcosf(value)) -
                            std::bit_cast<int32_t>(DoubleAcosInFloat(value));
      ASSERT_LE(std::abs(units), 1) << value;
      differences += units != 0;
    }
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
