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

struct Case {
  uint64_t x;
  uint64_t cos;
};

// Windows' results, from AMD's FMA3 cos as assembled, one or more inputs for
// each of its paths: |x| below 2^-27, below 2^-13, up to pi/4, the moderate
// reduction below 2e7 and the reduction through the bits of 2/pi above.
constexpr Case kWindowsResults[] = {
    {0x3e10000000000000, 0x3ff0000000000000},
    {0xbe38000000000000, 0x3ff0000000000000},
    {0x3e40000000000000, 0x3ff0000000000000},
    {0x3f1fffffffffffff, 0x3feffffffc000000},
    {0x3f20000000000000, 0x3feffffffc000000},
    {0xbf55000000000000, 0x3feffffe470003f5},
    {0x3fb999999999999a, 0x3fefd712f9a817c1},
    {0x3fe0000000000000, 0x3fec1528065b7d50},
    {0xbfe8000000000000, 0x3fe769fec655211f},
    {0x3fe921fb54442d17, 0x3fe6a09e667f3bce},
    {0x3fe921fb54442d18, 0x3fe6a09e667f3bcd},
    {0x3fe921fb54442d19, 0x3fe6a09e667f3bcc},
    {0x3ff0000000000000, 0x3fe14a280fb5068c},
    {0x3ff6a09e667f3bcd, 0x3fc3f5f6868470b3},
    {0x4000000000000000, 0xbfdaa22657537205},
    {0xc008000000000000, 0xbfefae04be85e5d2},
    {0x4024000000000000, 0xbfead9ac890c6b1f},
    {0x4059000000000000, 0x3feb981dbf665fdf},
    {0xc08f400000000000, 0x3fe1ff026793f1bb},
    {0x40c81cd6c8b43958, 0x3fe6b94c3bbe24b8},
    {0x40f86a0000000000, 0xbfeffac3841b3da7},
    {0x4172d687fffffff0, 0xbfea4ae3e74e6001},
    {0x417312d000000000, 0x3fe4ae5185bc07f7},
    {0xc17312d000000000, 0x3fe4ae5185bc07f7},
    {0x417312d020000000, 0x3fdb3232d4580e55},
    {0x4202a05f20000000, 0x3febf098901c931a},
    {0x4480f0cf064dd592, 0x3fe0be2cef01c8f4},
    {0xd4b249ad2594c37d, 0x3fed9757496841f5},
    {0x7e37e43c8800759c, 0xbfe2699022adc4c1},
    {0x7fefffffffffffff, 0xbfefffe62ecfab75},
};

TEST(WindowsMathCosTest, GivesWindowsResults) {
  for (const Case& c : kWindowsResults) {
    EXPECT_EQ(Bits(WindowsCos(Double(c.x))), c.cos) << std::hex << c.x;
  }
}

// Inputs from Windows' own results on which Windows rounds one way and glibc
// the other: one below pi/4, two through the moderate reduction and two
// through the reduction by the bits of 2/pi.
TEST(WindowsMathCosTest, RoundsAsWindowsWhereOtherLibrariesDiffer) {
  EXPECT_EQ(Bits(WindowsCos(-0x1.931dcb31c4ecep-2)),
            Bits(0x1.d8d61063f92f1p-1));
  EXPECT_EQ(Bits(WindowsCos(0x1.7cb197f71a78ep+16)),
            Bits(0x1.40ca5d9de6a9bp-1));
  EXPECT_EQ(Bits(WindowsCos(0x1.c5ca11f09c8c5p+22)),
            Bits(-0x1.7b8e0342551bap-1));
  EXPECT_EQ(Bits(WindowsCos(0x1.54a02ecb6c18ep+72)),
            Bits(0x1.ba15e11da7b9dp-2));
  EXPECT_EQ(Bits(WindowsCos(0x1.67bffe202849dp+839)),
            Bits(-0x1.a66a42f3b2581p-1));
}

// Near a multiple of pi/2 the reduction must keep the bits that cancel.
TEST(WindowsMathCosTest, ReducesNearMultiplesOfPiBy2) {
  EXPECT_EQ(Bits(WindowsCos(0x1.921fb54442d18p+0)), 0x3c91a62633145c07u);
  EXPECT_EQ(Bits(WindowsCos(0x1.921fb54442d18p+1)), 0xbff0000000000000u);
  EXPECT_EQ(Bits(WindowsCos(0x1.2d97c7f3321d2p+2)), 0xbcaa79394c9e8a0au);
  EXPECT_EQ(Bits(WindowsCos(0x1.921fb54442d18p+2)), 0x3ff0000000000000u);
  EXPECT_EQ(Bits(WindowsCos(355.0)), 0xbfefffffffc18e4cu);
  EXPECT_EQ(Bits(WindowsCos(103993.0)), 0x3fefffffffe6da77u);
  // The double nearest a multiple of pi/2.
  EXPECT_EQ(Bits(WindowsCos(Double(0x7506ac5b262ca1ff))), 0xbc214ae72e6ba22fu);
}

TEST(WindowsMathCosTest, GivesOneForZerosAndSubnormals) {
  EXPECT_EQ(Bits(WindowsCos(0.0)), 0x3ff0000000000000u);
  EXPECT_EQ(Bits(WindowsCos(-0.0)), 0x3ff0000000000000u);
  EXPECT_EQ(Bits(WindowsCos(Double(0x0000000000000001))), 0x3ff0000000000000u);
  EXPECT_EQ(Bits(WindowsCos(Double(0x800fffffffffffff))), 0x3ff0000000000000u);
}

// An infinity gives x64's default NaN, its sign set, and a NaN comes back
// quiet with its sign and payload.
TEST(WindowsMathCosTest, GivesWindowsNaNs) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(Bits(WindowsCos(kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsCos(-kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsCos(Double(0x7ff8000000000000))), 0x7ff8000000000000u);
  EXPECT_EQ(Bits(WindowsCos(Double(0x7ff0000000000001))), 0x7ff8000000000001u);
  EXPECT_EQ(Bits(WindowsCos(Double(0xfff4000000000123))), 0xfffc000000000123u);
  EXPECT_EQ(Bits(WindowsCos(Double(0xfff80000deadbeef))), 0xfff80000deadbeefu);
}

TEST(WindowsMathCosTest, IsEven) {
  for (uint64_t bits = 0x0010000000000000u; bits < 0x7ff0000000000000u;
       bits += 0x0000fedcba987654u) {
    const double x = Double(bits);
    EXPECT_EQ(Bits(WindowsCos(-x)), Bits(WindowsCos(x))) << x;
  }
}

// Every path stays within one unit in the last place of the system's cos.
TEST(WindowsMathCosTest, StaysWithinOneUnitOfTheSystemsCos) {
  for (uint64_t bits = 0x0010000000000000u; bits < 0x7ff0000000000000u;
       bits += 0x00000fedcba98765u) {
    const double x = Double(bits);
    const int64_t units = std::bit_cast<int64_t>(WindowsCos(x)) -
                          std::bit_cast<int64_t>(std::cos(x));
    // Results of opposite signs lie near zero, where no input of this
    // sweep falls.
    ASSERT_LE(std::llabs(units), 1) << x;
  }
}

}  // namespace
}  // namespace xrio
