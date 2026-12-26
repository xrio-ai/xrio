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

// Results Chrome on Windows' runtime gives for random inputs whose exact
// power lies within a thousandth of a unit in the last place of a rounding
// tie, where glibc's pow rounds the other way: the first two where glibc's
// result is the correctly rounded one, the last two where Chrome on Windows'
// is.
TEST(WindowsMathPowTest, GivesChromeOnWindowsResults) {
  EXPECT_EQ(Bits(WindowsPow(0x1.27c8f498fb3f1p+3, -0x1.ad241bcc9675ap+2)),
            Bits(0x1.66b05baf18f96p-22));
  EXPECT_EQ(Bits(WindowsPow(0x1.50137db4c87fap+2, 0x1.315403770a070p+0)),
            Bits(0x1.ce9e4a9f95822p+2));
  EXPECT_EQ(Bits(WindowsPow(0x1.1c02b325cf85cp+2, 0x1.2dfe5e5adc9aep+2)),
            Bits(0x1.1ae6e18acb08bp+10));
  EXPECT_EQ(Bits(WindowsPow(0x1.0b496845d3806p+2, -0x1.fb03a1ef8154cp+1)),
            Bits(0x1.c783710c32074p-9));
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
  // exponent clears a negative NaN base's sign, and leaves a positive one's.
  EXPECT_EQ(Bits(WindowsPow(Double(0xfffa987654321000u), 2.5)),
            0xfffa987654321000u);
  EXPECT_EQ(Bits(WindowsPow(Double(0xfffa987654321000u), 3.0)),
            0x7ffa987654321000u);
  EXPECT_EQ(Bits(WindowsPow(Double(0xfffa987654321000u), 2.0)),
            0xfffa987654321000u);
  EXPECT_EQ(Bits(WindowsPow(Double(0x7ff8000000012345u), 3.0)),
            0x7ff8000000012345u);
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
// unit in the last place of the system's own pow.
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
