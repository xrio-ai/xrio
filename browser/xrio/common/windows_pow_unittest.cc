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

// Results Chrome on Windows gives, from a page's random sample of powers,
// where pows of other libraries round the other way: glibc's, and a
// correctly rounded one for the first two.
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

// Subnormal bases, bases near one, large and tiny exponents and results near
// overflow and underflow each take their own path, and each stays within one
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
