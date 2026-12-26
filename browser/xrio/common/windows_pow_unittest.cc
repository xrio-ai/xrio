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

constexpr double kInfinity = std::numeric_limits<double>::infinity();

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// An input whose exact power lies 0.00003 of a unit in the last place below
// a rounding tie. Chrome on Windows rounds it up, past the correctly rounded
// result 0x1.76d6bc4ac7c29p-2.
TEST(WindowsMathPowTest, RoundsAsChromeOnWindowsNearATie) {
  EXPECT_EQ(Bits(WindowsPow(2.05, -1.4)), Bits(0x1.76d6bc4ac7c2ap-2));
}

// Results Chrome on Windows gives where pows of other libraries round the
// other way: glibc's, and a correctly rounded one for the first two. The
// inputs come from a fixed sample whose results Chrome on Windows gave: a
// 32-bit xorshift generator (shifts 13, 17, 5) seeded with 2, each draw
// divided by 2^32, the base ten times one draw and the exponent twenty times
// the next less ten.
TEST(WindowsMathPowTest, GivesChromeOnWindowsResults) {
  EXPECT_EQ(Bits(WindowsPow(0x1.223ca4c9p+3, 0x1.1a8dc48a8p+3)),
            Bits(0x1.102c508110259p+28));
  EXPECT_EQ(Bits(WindowsPow(0x1.0f5051dp+2, -0x1.8ede180bp+2)),
            Bits(0x1.02518be994a08p-13));
  EXPECT_EQ(Bits(WindowsPow(0x1.75d83a71p+1, 0x1.05a688fcp+3)),
            Bits(0x1.8fdfe1296f102p+12));
  EXPECT_EQ(Bits(WindowsPow(0x1.dad75538p-1, 0x1.03b793bp-2)),
            Bits(0x1.f64f0cd558380p-1));
}

// Results Chrome on Windows gives where whether one step is fused decides
// the last bit: the logarithm's last term, the first step of its polynomial
// and the second term of the exponential's, which are fused, and, near the
// subnormal range, the sum before the last rounding, which is not. Each comes
// out the other way with that one step done the other way.
TEST(WindowsMathPowTest, GivesChromeOnWindowsResultsWhereFusedStepsDecide) {
  EXPECT_EQ(Bits(WindowsPow(0x1.fda1dd944a5fbp-1, -0x1.2aa7c572a2a55p+17)),
            Bits(0x1.7404b8ed7b77bp+1022));
  EXPECT_EQ(Bits(WindowsPow(0x1.cf4e20c8affdbp-1, -0x1.cf583e773a92bp+11)),
            Bits(0x1.5c3c8357865b6p+534));
  EXPECT_EQ(Bits(WindowsPow(-0x1.235f62fd97b7cp+3, 0x1.98p+5)),
            Bits(-0x1.6fcdc90bf5a06p+162));
  EXPECT_EQ(Bits(WindowsPow(0x1.d4baab16570abp-6, 0x1.8be5e560888cdp+7)),
            Bits(0x1.06e57e526f3f2p-1015));
}

TEST(WindowsMathPowTest, GivesExactPowersExactly) {
  EXPECT_EQ(WindowsPow(2.0, 10.0), 1024.0);
  EXPECT_EQ(WindowsPow(-2.0, 3.0), -8.0);
  EXPECT_EQ(WindowsPow(10.0, -2.0), 0.01);
  EXPECT_EQ(WindowsPow(9.0, 0.5), 3.0);
  EXPECT_EQ(WindowsPow(2.0, -1074.0), Double(1));
  EXPECT_EQ(WindowsPow(2.0, 1023.0), 0x1p1023);
}

TEST(WindowsMathPowTest, HandlesZerosInfinitiesAndOne) {
  EXPECT_EQ(WindowsPow(0.0, 3.0), 0.0);
  EXPECT_EQ(Bits(WindowsPow(-0.0, 3.0)), Bits(-0.0));
  EXPECT_EQ(WindowsPow(0.0, -1.0), kInfinity);
  EXPECT_EQ(WindowsPow(-0.0, -3.0), -kInfinity);
  EXPECT_EQ(WindowsPow(-0.0, -2.0), kInfinity);
  EXPECT_EQ(WindowsPow(kInfinity, -1.0), 0.0);
  EXPECT_EQ(WindowsPow(-kInfinity, 3.0), -kInfinity);
  EXPECT_EQ(WindowsPow(0.5, kInfinity), 0.0);
  EXPECT_EQ(WindowsPow(0.5, -kInfinity), kInfinity);
  EXPECT_EQ(WindowsPow(-1.0, kInfinity), 1.0);
  EXPECT_EQ(WindowsPow(1.0, std::numeric_limits<double>::quiet_NaN()), 1.0);
  EXPECT_EQ(WindowsPow(std::numeric_limits<double>::quiet_NaN(), 0.0), 1.0);
  EXPECT_EQ(WindowsPow(2.0, 1024.0), kInfinity);
  EXPECT_EQ(WindowsPow(2.0, -1075.5), 0.0);
  EXPECT_TRUE(std::isnan(WindowsPow(-8.0, 1.0 / 3.0)));
  EXPECT_TRUE(
      std::isnan(WindowsPow(2.0, std::numeric_limits<double>::quiet_NaN())));
}

// NaNs come back as Chrome on Windows returns them, sign and payload
// included.
TEST(WindowsMathPowTest, GivesChromeOnWindowsNaNs) {
  // A negative base with a non-integer exponent: the negative default NaN.
  EXPECT_EQ(Bits(WindowsPow(-2.0, 0.5)), 0xfff8000000000000u);
  // A NaN base comes back quiet and wins over a NaN exponent; an odd integer
  // exponent turns its sign, as it turns a negative base's result.
  EXPECT_EQ(Bits(WindowsPow(Double(0xfffa987654321000u), 2.5)),
            0xfffa987654321000u);
  EXPECT_EQ(Bits(WindowsPow(Double(0xfffa987654321000u), 3.0)),
            0x7ffa987654321000u);
  EXPECT_EQ(Bits(WindowsPow(Double(0xfffa987654321000u), 2.0)),
            0xfffa987654321000u);
  EXPECT_EQ(Bits(WindowsPow(Double(0x7ff0000000000001u),
                            Double(0x7ff8000000012345u))),
            0x7ff8000000000001u);
  // x^0 and 1^y are 1 for a quiet NaN, and give a signaling NaN back quiet.
  EXPECT_EQ(WindowsPow(Double(0x7ff8000000012345u), 0.0), 1.0);
  EXPECT_EQ(Bits(WindowsPow(Double(0xfff0000000012345u), -0.0)),
            0xfff8000000012345u);
  EXPECT_EQ(WindowsPow(1.0, Double(0xfff8000000000000u)), 1.0);
  EXPECT_EQ(Bits(WindowsPow(1.0, Double(0x7ff0000000000001u))),
            0x7ff8000000000001u);
}

// Over a sweep of bases from subnormal to huge, near one among them, and
// exponents from -700 to 700, every normal finite result stays within one
// unit in the last place of the system's own pow, which is within a little
// more than half a unit of the exact power on every system Xrio Browser
// builds for.
TEST(WindowsMathPowTest, StaysWithinOneUnitOfTheSystemsPow) {
  const double bases[] = {0x1p-1060, 1e-300, 1e-5,  0.3,   0.999999,
                          1.0000001, 1.7,    3.14159, 1e5, 1e300};
  for (double base : bases) {
    for (double exponent = -700.0; exponent <= 700.0; exponent += 0.73) {
      const double expected = std::pow(base, exponent);
      const double result = WindowsPow(base, exponent);
      if (expected == 0.0 || std::isinf(expected) || expected < 0x1p-1022) {
        continue;
      }
      const int64_t units = static_cast<int64_t>(Bits(result)) -
                            static_cast<int64_t>(Bits(expected));
      ASSERT_LE(std::llabs(units), 1) << base << " ^ " << exponent;
    }
  }
}

}  // namespace
}  // namespace xrio
