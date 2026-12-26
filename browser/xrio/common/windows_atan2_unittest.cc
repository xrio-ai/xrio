// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>
#include <span>

#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

struct Case {
  uint64_t y;
  uint64_t x;
  uint64_t result;
};

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

void ExpectResults(std::span<const Case> cases) {
  for (const Case& c : cases) {
    EXPECT_EQ(Bits(WindowsAtan2(Double(c.y), Double(c.x))), c.result)
        << std::hex << "y=0x" << c.y << " x=0x" << c.x;
  }
}

TEST(WindowsMathAtan2Test, GivesEachQuadrantsSpecialValues) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();
  constexpr double kPi = 3.141592653589793;
  constexpr double kPiBy2 = 1.5707963267948966;
  constexpr double kPiBy4 = 0.7853981633974483;
  constexpr double kThreePiBy4 = 2.356194490192345;

  EXPECT_EQ(Bits(WindowsAtan2(0.0, 0.0)), Bits(0.0));
  EXPECT_EQ(Bits(WindowsAtan2(-0.0, 0.0)), Bits(-0.0));
  EXPECT_EQ(WindowsAtan2(0.0, -0.0), kPi);
  EXPECT_EQ(WindowsAtan2(-0.0, -0.0), -kPi);
  EXPECT_EQ(WindowsAtan2(0.0, -1.0), kPi);
  EXPECT_EQ(WindowsAtan2(-0.0, -1.0), -kPi);
  EXPECT_EQ(WindowsAtan2(1.0, 0.0), kPiBy2);
  EXPECT_EQ(WindowsAtan2(1.0, -0.0), kPiBy2);
  EXPECT_EQ(WindowsAtan2(-1.0, 0.0), -kPiBy2);
  EXPECT_EQ(WindowsAtan2(-1.0, -0.0), -kPiBy2);
  EXPECT_EQ(WindowsAtan2(kInfinity, kInfinity), kPiBy4);
  EXPECT_EQ(WindowsAtan2(-kInfinity, kInfinity), -kPiBy4);
  EXPECT_EQ(WindowsAtan2(kInfinity, -kInfinity), kThreePiBy4);
  EXPECT_EQ(WindowsAtan2(-kInfinity, -kInfinity), -kThreePiBy4);
  EXPECT_EQ(Bits(WindowsAtan2(1.0, kInfinity)), Bits(0.0));
  EXPECT_EQ(Bits(WindowsAtan2(-1.0, kInfinity)), Bits(-0.0));
  EXPECT_EQ(WindowsAtan2(1.0, -kInfinity), kPi);
  EXPECT_EQ(WindowsAtan2(-1.0, -kInfinity), -kPi);
  EXPECT_EQ(WindowsAtan2(kInfinity, 1.0), kPiBy2);
  EXPECT_EQ(WindowsAtan2(-kInfinity, -1.0), -kPiBy2);
}

// A NaN comes back quiet with its own sign and payload, x's before y's.
TEST(WindowsMathAtan2Test, GivesBackANaNsSignAndPayload) {
  static constexpr Case kCases[] = {
      {0x3ff0000000000000, 0x7ff00000deadbeef, 0x7ff80000deadbeef},
      {0x3ff0000000000000, 0xfff4000000000001, 0xfffc000000000001},
      {0x7ff4000000000002, 0x3ff0000000000000, 0x7ffc000000000002},
      {0xfff00000deadbeef, 0xbff0000000000000, 0xfff80000deadbeef},
      {0x7ff8000000000003, 0xfff4000000000004, 0xfffc000000000004},
      {0x7ff0000000000000, 0x7ff8000000000005, 0x7ff8000000000005},
      {0x0000000000000000, 0x7ff0000000000001, 0x7ff8000000000001},
  };
  ExpectResults(kCases);
}

// A quotient below the normal numbers is rounded half away from zero, not to
// even as a division would round it: 2^-1074 / 2 gives 2^-1074 on Windows,
// and 5 * 2^-1074 / 2 gives 3 * 2^-1074.
TEST(WindowsMathAtan2Test, RoundsASubnormalQuotientHalfAwayFromZero) {
  EXPECT_EQ(Bits(WindowsAtan2(Double(1), 2.0)), 1u);
  EXPECT_EQ(Bits(Double(1) / 2.0), 0u);
  EXPECT_EQ(Bits(WindowsAtan2(Double(5), 2.0)), 3u);
  EXPECT_EQ(Bits(WindowsAtan2(Double(0x8000000000000005), 2.0)),
            0x8000000000000003u);
  EXPECT_EQ(Bits(Double(5) / 2.0), 2u);
}

// Windows' results for each path of the computation, in each quadrant, with
// y and x swapped where the path depends on it.
TEST(WindowsMathAtan2Test, GivesWindowsResultsOnEachPath) {
  static constexpr Case kCases[] = {
      // |y| over 2^56 times |x|.
      {0x7ff0000000000000, 0x0000000000000001, 0x3ff921fb54442d18},
      {0x7ff0000000000000, 0x8000000000000001, 0x3ff921fb54442d18},
      {0xfff0000000000000, 0x0000000000000001, 0xbff921fb54442d18},
      {0xfff0000000000000, 0x8000000000000001, 0xbff921fb54442d18},
      // |y| over 2^56 times |x|, both below 1/4.
      {0x3fcfffffffffffff, 0x0000000000000001, 0x3ff921fb54442d18},
      {0x3fcfffffffffffff, 0x8000000000000001, 0x3ff921fb54442d18},
      {0xbfcfffffffffffff, 0x0000000000000001, 0xbff921fb54442d18},
      {0xbfcfffffffffffff, 0x8000000000000001, 0xbff921fb54442d18},
      // x negative, |x| over 2^56 times |y|.
      {0x0000000000000001, 0xfff0000000000000, 0x400921fb54442d18},
      {0x8000000000000001, 0xfff0000000000000, 0xc00921fb54442d18},
      // x negative, |x| over 2^56 times |y|, both below 1/4.
      {0x0000000000000001, 0xbfcfffffffffffff, 0x400921fb54442d18},
      {0x8000000000000001, 0xbfcfffffffffffff, 0xc00921fb54442d18},
      // x positive, |x| over 2^28 times |y|.
      {0x0000000000000001, 0x3fe0000000000000, 0x0000000000000002},
      {0x8000000000000001, 0x3fe0000000000000, 0x8000000000000002},
      // x positive, |x| over 2^28 times |y|, both below 1/4.
      {0x0000000000000001, 0x000fffffffffffff, 0x3cb0000000000001},
      {0x8000000000000001, 0x000fffffffffffff, 0xbcb0000000000001},
      // A subnormal y / x.
      {0x0000000000000001, 0x3ff0000000000000, 0x0000000000000001},
      {0x8000000000000001, 0x3ff0000000000000, 0x8000000000000001},
      // A subnormal y / x, both below 1/4.
      {0x0000000000000001, 0x3fcfffffffffffff, 0x0000000000000004},
      {0x8000000000000001, 0x3fcfffffffffffff, 0x8000000000000004},
      // y / x below the subnormals.
      {0x0000000000000001, 0x7ff0000000000000, 0x0000000000000000},
      {0x8000000000000001, 0x7ff0000000000000, 0x8000000000000000},
      // |v / u| above 1/16, from the table.
      {0x7fefffffffffffff, 0x7fefffffffffffff, 0x3fe921fb54442d18},
      {0x3ff0000000000000, 0x3fe0000000000000, 0x3ff1b6e192ebbe44},
      {0x7fefffffffffffff, 0xffefffffffffffff, 0x4002d97c7f3321d2},
      {0x3ff0000000000000, 0xbfe0000000000000, 0x4000468a8ace4df6},
      {0xffefffffffffffff, 0x7fefffffffffffff, 0xbfe921fb54442d18},
      {0xbff0000000000000, 0x3fe0000000000000, 0xbff1b6e192ebbe44},
      {0xffefffffffffffff, 0xffefffffffffffff, 0xc002d97c7f3321d2},
      {0xbff0000000000000, 0xbfe0000000000000, 0xc000468a8ace4df6},
      // |v / u| above 1/16, from the table, both below 1/4.
      {0x0000000000000001, 0x0000000000000001, 0x3fe921fb54442d18},
      {0x0000000000000002, 0x0000000000000001, 0x3ff1b6e192ebbe44},
      {0x0000000000000001, 0x8000000000000001, 0x4002d97c7f3321d2},
      {0x0000000000000002, 0x8000000000000001, 0x4000468a8ace4df6},
      {0x8000000000000001, 0x0000000000000001, 0xbfe921fb54442d18},
      {0x8000000000000002, 0x0000000000000001, 0xbff1b6e192ebbe44},
      {0x8000000000000001, 0x8000000000000001, 0xc002d97c7f3321d2},
      {0x8000000000000002, 0x8000000000000001, 0xc000468a8ace4df6},
      // |v / u| from 1e-8 to 1/16, by the series.
      {0x3fb0000000000000, 0x3ff0000000000000, 0x3faff55bb72cfdea},
      {0x3ff0000000000000, 0x3fb0000000000000, 0x3ff82250768ac529},
      {0x3fb0000000000000, 0xbff0000000000000, 0x4008a225e5677921},
      {0x3ff0000000000000, 0xbfb0000000000000, 0x3ffa21a631fd9508},
      {0xbfb0000000000000, 0x3ff0000000000000, 0xbfaff55bb72cfdea},
      {0xbff0000000000000, 0x3fb0000000000000, 0xbff82250768ac529},
      {0xbfb0000000000000, 0xbff0000000000000, 0xc008a225e5677921},
      {0xbff0000000000000, 0xbfb0000000000000, 0xbffa21a631fd9508},
      // |v / u| from 1e-8 to 1/16, by the series, both below 1/4.
      {0x0000000080000000, 0x000fffffffffffff, 0x3e9ffffffffffd57},
      {0x000fffffffffffff, 0x0000000080000000, 0x3ff921fad4442d18},
      {0x0000000080000000, 0x800fffffffffffff, 0x400921fb14442d18},
      {0x000fffffffffffff, 0x8000000080000000, 0x3ff921fbd4442d18},
      {0x8000000080000000, 0x000fffffffffffff, 0xbe9ffffffffffd57},
      {0x800fffffffffffff, 0x0000000080000000, 0xbff921fad4442d18},
      {0x8000000080000000, 0x800fffffffffffff, 0xc00921fb14442d18},
      {0x800fffffffffffff, 0x8000000080000000, 0xbff921fbd4442d18},
      // |v / u| below 1e-8.
      {0x7fefffffffffffff, 0x7ff0000000000000, 0x0000000000000000},
      {0x7ff0000000000000, 0x7fefffffffffffff, 0x3ff921fb54442d18},
      {0x7fefffffffffffff, 0xfff0000000000000, 0x400921fb54442d18},
      {0x7ff0000000000000, 0xffefffffffffffff, 0x3ff921fb54442d18},
      {0xffefffffffffffff, 0x7ff0000000000000, 0x8000000000000000},
      {0xfff0000000000000, 0x7fefffffffffffff, 0xbff921fb54442d18},
      {0xffefffffffffffff, 0xfff0000000000000, 0xc00921fb54442d18},
      {0xfff0000000000000, 0xffefffffffffffff, 0xbff921fb54442d18},
      // |v / u| below 1e-8, both below 1/4.
      {0x3c90000000000000, 0x3e45798ee2308c3a, 0x3e37d78400000000},
      {0x000fffffffffffff, 0x0000000000000001, 0x3ff921fb54442d17},
      {0x0000000000000001, 0x800fffffffffffff, 0x400921fb54442d18},
      {0x000fffffffffffff, 0x8000000000000001, 0x3ff921fb54442d19},
      {0xbc90000000000000, 0x3e45798ee2308c3a, 0xbe37d78400000000},
      {0x800fffffffffffff, 0x0000000000000001, 0xbff921fb54442d17},
      {0x8000000000000001, 0x800fffffffffffff, 0xc00921fb54442d18},
      {0x800fffffffffffff, 0x8000000000000001, 0xbff921fb54442d19},
  };
  ExpectResults(kCases);
}

// Windows' results where each multiply-add rounded twice would give another
// last bit: from the table's paths and its series, in several quadrants.
TEST(WindowsMathAtan2Test, GivesWindowsResultsWhereFusingDecides) {
  static constexpr Case kCases[] = {
      {0xc08f37471acb29e2, 0x408ede78a268c2dc, 0xbfe94fc11217bd15},
      {0xc07314089d28d5de, 0x40834d3b62e071bc, 0xbfdd605d4146491e},
      {0x408063037a729e22, 0x4075355d54e3ba9c, 0x3fefe2e5e8a83672},
      {0x408e3a1749b1a834, 0x4073820476819450, 0x3ff4237315c56f44},
      {0xc08e6223da1c8ae0, 0x408ceb85dfc85e0e, 0xbfe9ec156089f6b0},
      {0x4041d62cd0ba9980, 0x40820eb86f763742, 0x3faf9189d4e77da8},
      {0x403b9469d0f38800, 0x4080d7418d42c756, 0x3faa2e0c486f5a0f},
  };
  ExpectResults(kCases);
}

// The arguments of the sweep below: every table index and its neighbours'
// ratios in each quadrant, swapped and not, at many scales.
std::array<double, 2> SweepArguments(int i) {
  uint64_t state = static_cast<uint64_t>(i) * 0x9e3779b97f4a7c15u + 1;
  state ^= state >> 29;
  state *= 0xbf58476d1ce4e5b9u;
  state ^= state >> 32;
  const int index = 16 + i % 241;
  const double offset = static_cast<double>(state >> 12) * 0x1p-52 - 0.5;
  const double scale = std::ldexp(1.0, static_cast<int>(state % 1500) - 750);
  double y = (index + offset) / 256.0 * scale;
  double x = scale;
  if (i & 1) {
    y = x;
    x = (index + offset) / 256.0 * scale;
  }
  if (i & 2) {
    y = -y;
  }
  if (i & 4) {
    x = -x;
  }
  return {y, x};
}

// A wrong bit in any table entry changes this digest of the results over the
// sweep, which no row above would show for most entries.
TEST(WindowsMathAtan2Test, GivesWindowsResultsOverASweep) {
  uint64_t digest = 0xcbf29ce484222325u;
  for (int i = 0; i < 1 << 18; ++i) {
    const auto [y, x] = SweepArguments(i);
    const uint64_t result = Bits(WindowsAtan2(y, x));
    for (int byte = 0; byte < 8; ++byte) {
      digest ^= (result >> (8 * byte)) & 0xff;
      digest *= 0x100000001b3u;
    }
  }
  EXPECT_EQ(digest, 0xcde3d6baa6f48c69u);
}

// Over random arguments of every quadrant and magnitude, half of them near
// each other so that the table and the series take most, each result is
// within two units in the last place of the system's own atan2.
TEST(WindowsMathAtan2Test, StaysNearTheSystemsAtan2) {
  uint64_t state = 1;
  auto uniform = [&state] {
    state = state * 6364136223846793005u + 1442695040888963407u;
    return std::ldexp(static_cast<double>(state >> 11), -52) - 1.0;
  };
  auto exponent = [&state] {
    return static_cast<int>((state >> 20) % 2000) - 1000;
  };
  for (int i = 0; i < 200000; ++i) {
    const double y_mantissa = uniform();
    const double y = std::ldexp(y_mantissa, exponent());
    const double x_mantissa = uniform();
    const double x = i % 2 ? y * 32.0 * x_mantissa
                           : std::ldexp(x_mantissa, exponent());
    const int64_t units = std::bit_cast<int64_t>(WindowsAtan2(y, x)) -
                          std::bit_cast<int64_t>(std::atan2(y, x));
    ASSERT_LE(std::llabs(units), 2) << std::hexfloat << y << " " << x;
  }
}

}  // namespace
}  // namespace xrio
