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

constexpr uint32_t kPi = 0x40490fdb;
constexpr uint32_t kPiBy2 = 0x3fc90fdb;
constexpr uint32_t kPiBy4 = 0x3f490fdb;
constexpr uint32_t kThreePiBy4 = 0x4016cbe4;
constexpr uint32_t kSign = 0x80000000;

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

uint32_t Atan2fBits(uint32_t y, uint32_t x) {
  return Bits(WindowsAtan2f(Float(y), Float(x)));
}

float DoubleAtan2InFloat(float y, float x) {
  return static_cast<float>(
      std::atan2(static_cast<double>(y), static_cast<double>(x)));
}

TEST(WindowsMathAtan2fTest, GivesTheAxesExactly) {
  EXPECT_EQ(Atan2fBits(0x00000000, 0x00000000), 0x00000000u);
  EXPECT_EQ(Atan2fBits(0x80000000, 0x00000000), 0x80000000u);
  EXPECT_EQ(Atan2fBits(0x00000000, 0x80000000), kPi);
  EXPECT_EQ(Atan2fBits(0x80000000, 0x80000000), kPi | kSign);
  EXPECT_EQ(Atan2fBits(0x00000000, 0x3f800000), 0x00000000u);
  EXPECT_EQ(Atan2fBits(0x80000000, 0xbf800000), kPi | kSign);
  EXPECT_EQ(Atan2fBits(0x3f800000, 0x00000000), kPiBy2);
  EXPECT_EQ(Atan2fBits(0xbf800000, 0x80000000), kPiBy2 | kSign);
  // A positive y over a zero x of either sign gives pi/2.
  EXPECT_EQ(Atan2fBits(0x3f800000, 0x80000000), kPiBy2);
  EXPECT_EQ(Atan2fBits(0x00000001, 0x80000000), kPiBy2);
  EXPECT_EQ(Atan2fBits(0x7f800000, 0x80000000), kPiBy2);
}

TEST(WindowsMathAtan2fTest, HandlesInfinities) {
  EXPECT_EQ(Atan2fBits(0x7f800000, 0x7f800000), kPiBy4);
  EXPECT_EQ(Atan2fBits(0x7f800000, 0xff800000), kThreePiBy4);
  EXPECT_EQ(Atan2fBits(0xff800000, 0x7f800000), kPiBy4 | kSign);
  EXPECT_EQ(Atan2fBits(0xff800000, 0xff800000), kThreePiBy4 | kSign);
  EXPECT_EQ(Atan2fBits(0x7f800000, 0x3f800000), kPiBy2);
  EXPECT_EQ(Atan2fBits(0xff800000, 0xbf800000), kPiBy2 | kSign);
  EXPECT_EQ(Atan2fBits(0x3f800000, 0x7f800000), 0x00000000u);
  EXPECT_EQ(Atan2fBits(0xbf800000, 0x7f800000), 0x80000000u);
  EXPECT_EQ(Atan2fBits(0x3f800000, 0xff800000), kPi);
  EXPECT_EQ(Atan2fBits(0xbf800000, 0xff800000), kPi | kSign);
}

// A NaN comes back quiet with its sign and payload, x's where both are NaN,
// as Windows' table gives them.
TEST(WindowsMathAtan2fTest, GivesBackTheNaNItIsGiven) {
  EXPECT_EQ(Atan2fBits(0x288bc781, 0xffed9235), 0xffed9235u);
  EXPECT_EQ(Atan2fBits(0xffe9b9f1, 0x83844b40), 0xffe9b9f1u);
  EXPECT_EQ(Atan2fBits(0xecc1cb63, 0x7fc1375e), 0x7fc1375eu);
  EXPECT_EQ(Atan2fBits(0xffd1503b, 0xffdbf00e), 0xffdbf00eu);
  EXPECT_EQ(Atan2fBits(0xffdd0e0e, 0x7ffaefb2), 0x7ffaefb2u);
  // A signalling NaN comes back quiet.
  EXPECT_EQ(Atan2fBits(0x7f800001, 0x7f800001), 0x7fc00001u);
  EXPECT_EQ(Atan2fBits(0x7f800001, 0xff800001), 0xffc00001u);
  EXPECT_EQ(Atan2fBits(0x7fc00000, 0x7fa00000), 0x7fe00000u);
  EXPECT_EQ(Atan2fBits(0x7f800001, 0x80000000), 0x7fc00001u);
  EXPECT_EQ(Atan2fBits(0x7f800001, 0x7f800000), 0x7fc00001u);
}

// Windows compares the exponents of y and x as doubles, so a subnormal y
// counts at its true scale. Here that sends y / x to the division rather than
// to the series, which rounds it the other way.
TEST(WindowsMathAtan2fTest, ScalesASubnormalYByItsValue) {
  EXPECT_EQ(Atan2fBits(0x001e32c7, 0x0606d3cf), 0x38e55a75u);
  EXPECT_EQ(Atan2fBits(0x801db775, 0x060183a2), 0xb8eaf421u);
}

// Rows of Windows' table, on which another library rounds the other way.
TEST(WindowsMathAtan2fTest, GivesWindowsResults) {
  constexpr struct {
    uint32_t y;
    uint32_t x;
    uint32_t result;
  } kCases[] = {
      {0xc1c86200, 0x43d625ac, 0xbd6f45e4},
      {0x441bbd6b, 0x44718b50, 0x3f129bb2},
      {0x43c6a7e0, 0xc429de3e, 0x402732c1},
      {0xc3b9f01c, 0x4431064a, 0xbef79865},
      {0xf4bea973, 0xdcf4bb99, 0xbfc90fdb},
      {0x6e405d93, 0xa372db8f, 0x3fc90fdb},
      {0x3f800000, 0x3fc90fdb, 0x3f11211d},
      {0x3f000000, 0x40490fdb, 0x3e219e80},
      {0x15ba2bdd, 0x5c6e4337, 0x000000c8},
      {0x35339774, 0x7d28f934, 0x00000022},
      {0x07e33868, 0x4ef25c07, 0x00000078},
  };
  for (const auto& c : kCases) {
    EXPECT_EQ(Atan2fBits(c.y, c.x), c.result)
        << std::hex << c.y << ", " << c.x;
  }
}

// Inputs at the cuts of the exponent difference (26, -13, -26 and -150), at
// the lookup table's ends, in the series, of subnormal results, and in each
// quadrant.
TEST(WindowsMathAtan2fTest, GivesTheSourcesResultsAtItsCuts) {
  constexpr struct {
    uint32_t y;
    uint32_t x;
    uint32_t result;
  } kCases[] = {
      {0x3f800000, 0x3f800000, 0x3f490fdb},
      {0x3f800000, 0xbf800000, 0x4016cbe4},
      {0xbf800000, 0xbf800000, 0xc016cbe4},
      {0x40400000, 0x40800000, 0x3f24bc7d},
      {0xc0400000, 0xc0800000, 0xc01fe0bb},
      {0x3f000000, 0x40e00000, 0x3d9209a6},
      {0x3dcccccd, 0x41200000, 0x3c23d5a5},
      {0x41200000, 0x3dcccccd, 0x3fc7c82f},
      {0x38d1b717, 0x3f800000, 0x38d1b717},
      {0x38d1b717, 0xbf800000, 0x40490e37},
      {0x3d800000, 0x3f800000, 0x3d7faade},
      {0x3d800001, 0x3f800000, 0x3d7faae0},
      {0x3d7fffff, 0x3f800000, 0x3d7faadd},
      {0x3a800000, 0x3f800000, 0x3a7ffffb},
      {0x00000001, 0x3f800000, 0x00000001},
      {0x00000001, 0x34000000, 0x00800000},
      {0x00400000, 0x3f800000, 0x00400000},
      {0x00400000, 0x40000000, 0x00200000},
      {0x00000001, 0xbf800000, 0x40490fdb},
      {0x00800000, 0x7f7fffff, 0x00000000},
      {0x80800000, 0x7f7fffff, 0x80000000},
      {0x4c800000, 0x3f800000, 0x3fc90fdb},
      {0x4c7fffff, 0x3f800000, 0x3fc90fdb},
      {0x3f800000, 0x46000000, 0x39000000},
      {0x3f800000, 0x45ffffff, 0x39000000},
      {0x3f800000, 0xcc800000, 0x40490fdb},
      {0x3f800000, 0xcd000000, 0x40490fdb},
      {0x7f7fffff, 0x00000001, 0x3fc90fdb},
      {0xbf3504f3, 0x3f3504f3, 0xbf490fdb},
      {0x3f4ccccd, 0xbf19999a, 0x400db70d},
      {0x40490fdb, 0x402df854, 0x3f5b85e5},
      {0xc0490fdb, 0xc02df854, 0xc0122e61},
  };
  for (const auto& c : kCases) {
    EXPECT_EQ(Atan2fBits(c.y, c.x), c.result)
        << std::hex << c.y << ", " << c.x;
  }
}

TEST(WindowsMathAtan2fTest, StaysWithinOneUnitOfTheDoubleResultInFloat) {
  int differences = 0;
  uint32_t state = 1;
  for (int i = 0; i < 100000; ++i) {
    // Finite y and x of any sign whose exponents differ by at most 31.
    state = state * 1664525u + 1013904223u;
    const uint32_t x =
        (state & 0x807fffff) | (((state >> 23) % 200 + 20) << 23);
    state = state * 1664525u + 1013904223u;
    const uint32_t exponent = ((x >> 23) & 0xff) - 15 + ((state >> 23) & 31);
    const uint32_t y = (state & 0x807fffff) | (exponent << 23);
    const int32_t units =
        std::bit_cast<int32_t>(WindowsAtan2f(Float(y), Float(x))) -
        std::bit_cast<int32_t>(DoubleAtan2InFloat(Float(y), Float(x)));
    ASSERT_LE(std::abs(units), 1) << std::hex << y << ", " << x;
    differences += units != 0;
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
