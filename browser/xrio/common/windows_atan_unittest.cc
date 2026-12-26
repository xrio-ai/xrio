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

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

constexpr uint64_t kHalfPi = 0x3ff921fb54442d18;

struct Case {
  uint64_t input;
  uint64_t result;
};

// Windows' results for inputs in each interval of the argument reduction, at
// its cuts and on either side of them, with both signs.
constexpr Case kSample[] = {
    {0x3fd0000000000000, 0x3fcf5b75f92c80dd},  // 0.25
    {0xbfd0000000000000, 0xbfcf5b75f92c80dd},  // -0.25
    {0x3fe0000000000000, 0x3fddac670561bb4f},  // 0.5
    {0x3fe8000000000000, 0x3fe4978fa3269ee1},  // 0.75
    {0xbfe8000000000000, 0xbfe4978fa3269ee1},  // -0.75
    {0x3ff0000000000000, 0x3fe921fb54442d18},  // 1
    {0x3ff8000000000000, 0x3fef730bd281f69b},  // 1.5
    {0x4000000000000000, 0x3ff1b6e192ebbe44},  // 2
    {0x4008000000000000, 0x3ff3fc176b7a8560},  // 3
    {0x4024000000000000, 0x3ff789bd2c160054},  // 10
    {0xc024000000000000, 0xbff789bd2c160054},  // -10
    {0x4202a05f20000000, 0x3ff921fb543d4de0},  // 1e10
    {0x3ddb7cdfd9d7bdbb, 0x3ddb7cdfd9d7bdbb},  // 1e-10
    {0x3fb999999999999a, 0x3fb983e282e2cc4d},  // 0.1
    {0x3ff0000000000001, 0x3fe921fb54442d19},  // 1 + 2^-52
    {0xbff6666666666666, 0xbfee6ae1355353cf},  // -1.4
    {0x3fdc000000000000, 0x3fda64eec3cc23fd},  // 7/16
    {0x3fdc000000000001, 0x3fda64eec3cc23fe},
    {0x3fe6000000000000, 0x3fe345f01cce37bb},  // 11/16
    {0x3fe6000000000001, 0x3fe345f01cce37bc},
    {0x3ff3000000000000, 0x3febde70ed439fe7},  // 19/16
    {0x3ff3000000000001, 0x3febde70ed439fe8},
    {0x4003800000000000, 0x3ff2e75728833a54},  // 39/16
    {0x4003800000000001, 0x3ff2e75728833a54},
    {0x4370000000000001, kHalfPi},  // Just past 2^56.
    {0x43d0dc0000000000, kHalfPi},
    {0x43d0dc0000000001, kHalfPi},
    {0x7fefffffffffffff, kHalfPi},
};

TEST(WindowsMathAtanTest, GivesWindowsResults) {
  for (const Case& c : kSample) {
    EXPECT_EQ(Bits(WindowsAtan(Double(c.input))), c.result)
        << std::hex << c.input;
  }
}

// atan(pi): a correctly rounded atan gives the next value up.
TEST(WindowsMathAtanTest, RoundsAsWindowsWhereACorrectlyRoundedAtanDiffers) {
  EXPECT_EQ(Bits(WindowsAtan(Double(0x400921fb54442d18))), 0x3ff433b8a322ddd2u);
}

// Inputs whose results depend on whether each multiply-add of the source
// rounds once or twice: Windows rounds once.
TEST(WindowsMathAtanTest, RoundsEachMultiplyAddAsWindows) {
  EXPECT_EQ(Bits(WindowsAtan(Double(0x400713674a4d2d00))), 0x3ff3cb135ea1a19eu);
  EXPECT_EQ(Bits(WindowsAtan(Double(0xbfd7923e0293c800))), 0xbfd695a950642cc9u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0x3fdbffffffffffdc))), 0x3fda64eec3cc23deu);
  EXPECT_EQ(Bits(WindowsAtan(Double(0xbfcce5057d597cac))), 0xbfcc6b1512791e1au);
}

TEST(WindowsMathAtanTest, HandlesZerosInfinitiesAndSubnormals) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(Bits(WindowsAtan(0.0)), Bits(0.0));
  EXPECT_EQ(Bits(WindowsAtan(-0.0)), Bits(-0.0));
  EXPECT_EQ(Bits(WindowsAtan(kInfinity)), kHalfPi);
  EXPECT_EQ(Bits(WindowsAtan(-kInfinity)), kHalfPi | 0x8000000000000000u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0x0000000000000001))), 0x0000000000000001u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0x8010000000000000))), 0x8010000000000000u);
}

TEST(WindowsMathAtanTest, ReturnsNaNsQuietWithTheirSignAndPayload) {
  EXPECT_EQ(Bits(WindowsAtan(Double(0x7ff8000000000000))), 0x7ff8000000000000u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0xfff8000000000000))), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0x7ff0000000000001))), 0x7ff8000000000001u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0xfff4000000000000))), 0xfffc000000000000u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0x7ff8dead0000beef))), 0x7ff8dead0000beefu);
  EXPECT_EQ(Bits(WindowsAtan(Double(0xfff5fa2236853d72))), 0xfffdfa2236853d72u);
  EXPECT_EQ(Bits(WindowsAtan(Double(0xfffed7cf8fe3ad61))), 0xfffed7cf8fe3ad61u);
}

// Every interval of the reduction, both signs, stays within one unit in the
// last place of the system's atan.
TEST(WindowsMathAtanTest, StaysWithinOneUnitOfTheSystemsAtan) {
  for (uint64_t bits = 1; bits < 0x7ff0000000000000u;
       bits += 0x000007f00001d7a3u) {
    for (const uint64_t sign : {uint64_t{0}, uint64_t{0x8000000000000000u}}) {
      const double value = Double(bits | sign);
      const int64_t units = std::bit_cast<int64_t>(WindowsAtan(value)) -
                            std::bit_cast<int64_t>(std::atan(value));
      ASSERT_LE(std::llabs(units), 1) << value;
    }
  }
}

}  // namespace
}  // namespace xrio
