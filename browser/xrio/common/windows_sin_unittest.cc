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
  uint64_t sin;
};

// Windows' results, from AMD's FMA3 sin as assembled, one or more inputs for
// each of its paths: |x| below 2^-27, below 2^-13, below pi/4, the moderate
// reduction below 2e7 and the reduction through the bits of 2/pi above.
constexpr Case kWindowsResults[] = {
    {0x3e10000000000000, 0x3e10000000000000},
    {0xbe38000000000000, 0xbe38000000000000},
    {0x3e40000000000000, 0x3e40000000000000},
    {0x3f1fffffffffffff, 0x3f1ffffffeaaaaaa},
    {0x3f20000000000000, 0x3f1ffffffeaaaaab},
    {0xbf55000000000000, 0xbf54ffff9f880085},
    {0x3fb999999999999a, 0x3fb98eaecb8bcb2c},
    {0x3fe0000000000000, 0x3fdeaee8744b05f0},
    {0xbfe8000000000000, 0xbfe5cffc16bf8f0d},
    {0x3fe921fb54442d17, 0x3fe6a09e667f3bcc},
    {0x3fe921fb54442d18, 0x3fe6a09e667f3bcd},
    {0x3fe921fb54442d19, 0x3fe6a09e667f3bcd},
    {0x3ff0000000000000, 0x3feaed548f090cee},
    {0x3ff6a09e667f3bcd, 0x3fef9bc75444858b},
    {0x4000000000000000, 0x3fed18f6ead1b446},
    {0xc008000000000000, 0xbfc210386db6d55b},
    {0x4024000000000000, 0xbfe1689ef5f34f52},
    {0x4059000000000000, 0xbfe03425b78c4db8},
    {0xc08f400000000000, 0xbfea75cc150a206b},
    {0x40c81cd6c8b43958, 0xbfe687d5890974a5},
    {0x40f86a0000000000, 0x3fa24daa9c527e96},
    {0x4172d687fffffff0, 0xbfe23d792726e7c0},
    {0x417312d000000000, 0xbfe86b5308e2aff2},
    {0xc17312d000000000, 0x3fe86b5308e2aff2},
    {0x417312d020000000, 0x3fecf7943901419a},
    {0x4202a05f20000000, 0xbfdf334c7896a4e3},
    {0x4480f0cf064dd592, 0xbfeb453ab76bf397},
    {0xd4b249ad2594c37d, 0x3fd85c5e5b929359},
    {0x7e37e43c8800759c, 0xbfea2c16b010e385},
    {0x7fefffffffffffff, 0x3f7452fc98b34e97},
};

TEST(WindowsMathSinTest, GivesWindowsResults) {
  for (const Case& c : kWindowsResults) {
    EXPECT_EQ(Bits(WindowsSin(Double(c.x))), c.sin) << std::hex << c.x;
  }
}

// Inputs from Windows' own results on which Windows rounds one way and glibc
// the other: one below pi/4, two through the moderate reduction and two
// through the reduction by the bits of 2/pi.
TEST(WindowsMathSinTest, RoundsAsWindowsWhereOtherLibrariesDiffer) {
  EXPECT_EQ(Bits(WindowsSin(0x1.1dec30b61ad48p-1)), Bits(0x1.0f4a9a5f80965p-1));
  EXPECT_EQ(Bits(WindowsSin(0x1.0b391e9379380p+13)),
            Bits(-0x1.16555cbe01681p-2));
  EXPECT_EQ(Bits(WindowsSin(-0x1.1957f6fc2ad8ap+20)),
            Bits(0x1.041561fe2ce4dp-3));
  EXPECT_EQ(Bits(WindowsSin(0x1.c3f9c4f3c0c7cp+72)),
            Bits(-0x1.27183037d54bdp-3));
  EXPECT_EQ(Bits(WindowsSin(-0x1.f499e160de247p+661)),
            Bits(0x1.49b6b7e99c94ap-1));
}

// Near a multiple of pi/2 the reduction must keep the bits that cancel.
TEST(WindowsMathSinTest, ReducesNearMultiplesOfPiBy2) {
  EXPECT_EQ(Bits(WindowsSin(0x1.921fb54442d18p+0)), 0x3ff0000000000000u);
  EXPECT_EQ(Bits(WindowsSin(0x1.921fb54442d18p+1)), 0x3ca1a62633145c07u);
  EXPECT_EQ(Bits(WindowsSin(0x1.2d97c7f3321d2p+2)), 0xbff0000000000000u);
  EXPECT_EQ(Bits(WindowsSin(0x1.921fb54442d18p+2)), 0xbcb1a62633145c07u);
  EXPECT_EQ(Bits(WindowsSin(355.0)), 0xbeff9bd0307d1de3u);
  EXPECT_EQ(Bits(WindowsSin(103993.0)), 0xbef40efdf1eb8de7u);
  // The double nearest a multiple of pi/2.
  EXPECT_EQ(Bits(WindowsSin(Double(0x7506ac5b262ca1ff))), 0x3ff0000000000000u);
}

TEST(WindowsMathSinTest, KeepsZerosAndSubnormals) {
  EXPECT_EQ(Bits(WindowsSin(0.0)), 0x0000000000000000u);
  EXPECT_EQ(Bits(WindowsSin(-0.0)), 0x8000000000000000u);
  EXPECT_EQ(Bits(WindowsSin(Double(0x0000000000000001))), 0x0000000000000001u);
  EXPECT_EQ(Bits(WindowsSin(Double(0x800fffffffffffff))), 0x800fffffffffffffu);
}

// An infinity gives x64's default NaN, its sign set, and a NaN comes back
// quiet with its sign and payload.
TEST(WindowsMathSinTest, GivesWindowsNaNs) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(Bits(WindowsSin(kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsSin(-kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsSin(Double(0x7ff8000000000000))), 0x7ff8000000000000u);
  EXPECT_EQ(Bits(WindowsSin(Double(0x7ff0000000000001))), 0x7ff8000000000001u);
  EXPECT_EQ(Bits(WindowsSin(Double(0xfff4000000000123))), 0xfffc000000000123u);
  EXPECT_EQ(Bits(WindowsSin(Double(0xfff80000deadbeef))), 0xfff80000deadbeefu);
}

TEST(WindowsMathSinTest, IsOdd) {
  for (uint64_t bits = 0x0010000000000000u; bits < 0x7ff0000000000000u;
       bits += 0x0000fedcba987654u) {
    const double x = Double(bits);
    EXPECT_EQ(Bits(WindowsSin(-x)), Bits(-WindowsSin(x))) << x;
  }
}

// Every path stays within one unit in the last place of the system's sin.
TEST(WindowsMathSinTest, StaysWithinOneUnitOfTheSystemsSin) {
  for (uint64_t bits = 0x0010000000000000u; bits < 0x7ff0000000000000u;
       bits += 0x00000fedcba98765u) {
    const double x = Double(bits);
    const int64_t units = std::bit_cast<int64_t>(WindowsSin(x)) -
                          std::bit_cast<int64_t>(std::sin(x));
    // Results of opposite signs lie near zero, where no input of this
    // sweep falls.
    ASSERT_LE(std::llabs(units), 1) << x;
  }
}

}  // namespace
}  // namespace xrio
