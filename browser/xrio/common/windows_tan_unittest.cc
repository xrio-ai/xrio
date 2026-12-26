// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include <bit>
#include <cmath>
#include <cstdint>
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

TEST(WindowsMathTanTest, KeepsTheSignOfZero) {
  EXPECT_EQ(Bits(WindowsTan(0.0)), Bits(0.0));
  EXPECT_EQ(Bits(WindowsTan(-0.0)), Bits(-0.0));
}

// An infinity gives the negative quiet NaN Windows calls indefinite, and a
// NaN comes back quiet with its sign and payload.
TEST(WindowsMathTanTest, GivesWindowsNaNs) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(Bits(WindowsTan(kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsTan(-kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsTan(Double(0x7ff8000000000000))), 0x7ff8000000000000u);
  EXPECT_EQ(Bits(WindowsTan(Double(0x7ff0123456789abc))), 0x7ff8123456789abcu);
  EXPECT_EQ(Bits(WindowsTan(Double(0xfff0000000000001))), 0xfff8000000000001u);
  EXPECT_EQ(Bits(WindowsTan(Double(0xfffc000000000abc))), 0xfffc000000000abcu);
}

// Below 2^-27 the result is the argument itself, subnormals included.
TEST(WindowsMathTanTest, GivesTinyArgumentsBack) {
  for (const uint64_t bits :
       {uint64_t{0x0000000000000001}, uint64_t{0x000fffffffffffff},
        uint64_t{0x0010000000000000}, uint64_t{0x3c90000000000000},
        uint64_t{0x3e3fffffffffffff}}) {
    EXPECT_EQ(Bits(WindowsTan(Double(bits))), bits);
    EXPECT_EQ(Bits(WindowsTan(Double(bits | 0x8000000000000000))),
              bits | 0x8000000000000000);
  }
}

TEST(WindowsMathTanTest, IsOdd) {
  for (uint64_t bits = 0x0000000000000001; bits < 0x7ff0000000000000;
       bits += 0x0000123456789abd) {
    EXPECT_EQ(Bits(WindowsTan(-Double(bits))),
              Bits(WindowsTan(Double(bits))) ^ 0x8000000000000000)
        << Double(bits);
  }
}

// Results of AMD's FMA3 tan as assembled, the source of this port, with
// their bits: each path, each side of each cut, values next to multiples of
// pi/2 (where the result is huge or tiny) and the largest arguments.
struct Case {
  uint64_t argument;
  uint64_t result;
};
constexpr Case kSourceCases[] = {
    // Below pi/4, both sides of 0.68, where the argument is moved by pi/4.
    {0xbfd2be885d01cd60, 0xbfd34c9ce1b61ac7},
    {0xbfdf27211f4d747d, 0xbfe0ef83e9e1d16b},
    {0x1dadec2d4351d05c, 0x1dadec2d4351d05c},
    {0xbfe614ebdb123277, 0xbfea69e5346e95b7},
    {0x3fe172226e857b94, 0x3fe3686ab9e88986},
    {0xbfe1c0cbdc237778, 0xbfe3d4a5ab10c96d},
    // Below 2^-13.
    {0x3d89eb402b5b976c, 0x3d89eb402b5b976c},
    {0xbcb00d052ddaeaa4, 0xbcb00d052ddaeaa4},
    // From pi/4 to 2e7, the shorter reduction.
    {0x4147aef5064eb60a, 0x40058ffd64b5591b},
    {0xc04172f3116ac4b6, 0xbfd6ad47ace4443e},
    {0x4044a1bf2fbdd553, 0x3fdcce8bd0d04c7b},
    {0xc1728bfb339f2950, 0xbfd7c50b765e7bfd},
    {0xc0585952f84735ed, 0xbf79dfbfd856b472},
    {0x415af55469c0a7fb, 0xbfee31e8bfe3f2cb},
    // From 2e7 to the largest double, the longer reduction.
    {0xe53337d6206669e0, 0xc009a68734a6bc57},
    {0xe5360c7f086ed75f, 0xbfd8123fd5ca2b26},
    {0xeb1b2a92c4a71e83, 0xbfe369aaf49caa67},
    {0x613431fbbb2a58a4, 0xbff678315becde3b},
    {0xccfd2de1420258b0, 0x3ff8602192ffa129},
    {0xdbee0b512f858eaa, 0x3fe64cfc563d4c1e},
    // Random mantissas at random exponents.
    {0x8fd5c903199f2124, 0x8fd5c903199f2124},
    {0xe04f52c98728533f, 0xc03b42db08326531},
    {0x4a33a950f7023de3, 0xbfd4ac82a77d68e0},
    {0x8a5a06d9bacd81a3, 0x8a5a06d9bacd81a3},
    {0xe2d5bb3aafb49a15, 0x3fd273fe7f9e6f20},
    {0x15a67779d870e25c, 0x15a67779d870e25c},
    // Next to odd multiples of pi/2, where the result is huge, and next to
    // multiples of pi, where it is tiny.
    {0xc08f902d22539ea2, 0x4303278e248628e5},
    {0x4051abe4b73fefb5, 0x430d07486ad8df41},
    {0xc051abe4b73fefb5, 0xc30d07486ad8df41},
    {0x400921fb54442d18, 0xbca1a62633145c07},
    {0xc00921fb54442d18, 0x3ca1a62633145c07},
    {0x400921fb54442d17, 0xbcc469898cc51702},
    {0xc1683747634e92a6, 0xc2a2d903db927fc7},
    {0x4161055ead8e9595, 0x42c2bab9cf60512d},
    {0xc161055ead8e9595, 0xc2c2bab9cf60512d},
    {0x4176efcb6f773345, 0xbcf40f0bbac22c66},
    {0xc176efcb6f773345, 0x3cf40f0bbac22c66},
    {0x416077ca51e279af, 0x3d469483fbed192f},
    // Each side of each cut (pi/4, 0.68, 2e7), the largest double, and the
    // double nearest a multiple of pi/2 of all, 6381956970095103 * 2^797.
    {0x7fefffffffffffff, 0xbf74530cfe729484},
    {0xffefffffffffffff, 0x3f74530cfe729484},
    {0x3fe921fb54442d17, 0x3feffffffffffffd},
    {0xbfe921fb54442d17, 0xbfeffffffffffffd},
    {0x3fe921fb54442d18, 0x3fefffffffffffff},
    {0xbfe921fb54442d18, 0xbfefffffffffffff},
    {0x3fe5c28f5c28f5c3, 0x3fe9e08dd1f8d294},
    {0xbfe5c28f5c28f5c3, 0xbfe9e08dd1f8d294},
    {0x3fe5c28f5c28f5c4, 0x3fe9e08dd1f8d296},
    {0xbfe5c28f5c28f5c4, 0xbfe9e08dd1f8d296},
    {0x417312cfffffffff, 0xbff2e465941dde71},
    {0xc17312cfffffffff, 0x3ff2e465941dde71},
    {0x417312d000000000, 0xbff2e46591b8f463},
    {0xc17312d000000000, 0x3ff2e46591b8f463},
    {0x7506ac5b262ca1ff, 0xc3bd9ba9a7975636},
    {0xf506ac5b262ca1ff, 0x43bd9ba9a7975636},
};

TEST(WindowsMathTanTest, GivesItsSourcesResults) {
  for (const Case& c : kSourceCases) {
    EXPECT_EQ(Bits(WindowsTan(Double(c.argument))), c.result)
        << std::hexfloat << Double(c.argument);
  }
}

// Windows' own results on a processor with FMA3, where its SSE2 path, the
// same code with no step fused, or another system's tan rounds the other way.
constexpr Case kWindowsCases[] = {
    {0x3fcdda675517f6e8, 0x3fce680e6fe252c3},
    {0x3fe49acceff97d14, 0x3fe805102a771f99},
    {0x40dd1b4fb8dd77ec, 0x3ff6aaeaa462a89d},
    {0xc0f21a1df53f2b4c, 0xc00199765b8d8ed3},
    {0x4480f0cf064dd592, 0xbffa0f79c1b6b258},
    {0xcf1822ffbc688778, 0xbfdeef6eafab4401},
    {0xd95bafc8f2a4d27b, 0x3fe1a5ffdd96d09a},
};

TEST(WindowsMathTanTest, GivesWindowsResults) {
  for (const Case& c : kWindowsCases) {
    EXPECT_EQ(Bits(WindowsTan(Double(c.argument))), c.result)
        << std::hexfloat << Double(c.argument);
  }
}

}  // namespace
}  // namespace xrio
