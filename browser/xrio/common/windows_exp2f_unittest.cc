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

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

float CorrectlyRounded(float value) {
  return static_cast<float>(std::exp2(static_cast<double>(value)));
}

// Arguments, with the bits Windows' exp2f gives for them: special values,
// arguments where other implementations round the other way, and a spread
// of ordinary ones.
TEST(WindowsMathExp2fTest, GivesWindowsResults) {
  struct Row {
    uint32_t x;
    uint32_t windows;
  };
  constexpr Row kRows[] = {
      {0x00000000, 0x3f800000}, {0x80000000, 0x3f800000},
      {0x7f800000, 0x7f800000}, {0xff800000, 0x00000000},
      {0x7fc00000, 0x7fc00000}, {0x3f800000, 0x40000000},
      {0xbf800000, 0x3f000000}, {0x3f000000, 0x3fb504f3},
      {0xbf000000, 0x3f3504f3}, {0x40000000, 0x40800000},
      {0xc0000000, 0x3e800000}, {0x40400000, 0x41000000},
      {0xc0400000, 0x3e000000}, {0x3dcccccd, 0x3f892fdf},
      {0x41200000, 0x44800000}, {0x40490fdb, 0x410d331d},
      {0xc0490fdb, 0x3de8118d}, {0x3fc90fdb, 0x403e1fba},
      {0x402df854, 0x40d2969d}, {0x44317218, 0x7f800000},
      {0xc43a4887, 0x00000000}, {0x64078678, 0x7f800000},
      {0x5a000000, 0x7f800000}, {0xda000000, 0x00000000},
      {0x5f000000, 0x7f800000}, {0x3727c5ac, 0x3f80003a},
      {0x47c35000, 0x7f800000}, {0x4087f7cf, 0x41981cf1},
      {0x40ce2d0e, 0x42ae01bd}, {0x40033333, 0x4084838f},
      {0xbfb33333, 0x3ec20300}, {0x3f38a91e, 0x3fd308aa},
      {0x3dcd417c, 0x3f89354b}, {0x3eab187c, 0x3fa15d14},
      {0x3ed3cd0a, 0x3faa8163}, {0x3f59f711, 0x3fe6f2c5},
      {0x3f5acab4, 0x3fe77742}, {0xbf6997d7, 0x3f08018c},
      {0xbd90a549, 0x3f73c4ed}, {0x40b64ba9, 0x424f7779},
      {0xc3152082, 0x00000001}, {0xc315f5a0, 0x00000001},
      {0xc315fea3, 0x00000001}, {0xc3150ad7, 0x00000001},
      {0xc3159bea, 0x00000001}, {0xc3152ba6, 0x00000001},
      {0xc3158a31, 0x00000001}, {0x3ea5f974, 0x3fa03fab},
      {0x42b4f483, 0x6cb239cb}, {0x40e3b725, 0x430aba28},
      {0x428bc9f7, 0x626df101}, {0xc18eeaa2, 0x368c991d},
      {0xc315b15c, 0x00000001}, {0x3db41a94, 0x3f880b8d},
      {0x3c1b2cda, 0x3f80d7d4}, {0xc4842684, 0x00000000},
      {0xc48062d6, 0x00000000}, {0xc481e8f9, 0x00000000},
      {0xc4832c2f, 0x00000000}, {0xc481c70b, 0x00000000},
      {0xc4822501, 0x00000000}, {0xc4810b21, 0x00000000},
      {0xc4802bd4, 0x00000000}, {0xc481f60a, 0x00000000},
      {0xc4810a53, 0x00000000}, {0xc480746a, 0x00000000},
      {0xc4810b9d, 0x00000000}, {0xc480269c, 0x00000000},
      {0xc48603be, 0x00000000}, {0xc48563d6, 0x00000000},
      {0xc480500b, 0x00000000}, {0xc48276c8, 0x00000000},
      {0xc480714d, 0x00000000}, {0xc485e00d, 0x00000000},
      {0xbf0c44a2, 0x3f2f1aeb}, {0xbf14ed6c, 0x3f2b0c21},
      {0x3f3b9a79, 0x3fd4b8d9}, {0xbe082087, 0x3f697714},
      {0xbf0b22a6, 0x3f2fa49e}, {0x3eebf14b, 0x3fb02b8c},
      {0x3ee7e6ee, 0x3faf3586}, {0xbe8ad339, 0x3f542341},
      {0xbf7be686, 0x3f016dbf}, {0xbe9dd4d2, 0x3f4ebfb6},
      {0xbe66c3aa, 0x3f5afa73}, {0xbe9b82a9, 0x3f4f6647},
      {0xbf20e621, 0x3f259788}, {0xbe1e15ca, 0x3f66054e},
      {0x3f29d4b0, 0x3fcaba5f}, {0x3eb3f492, 0x3fa34f88},
      {0x3f014425, 0x3fb5a418}, {0xbe225366, 0x3f655c84},
      {0xc45c796d, 0x00000000}, {0xc3017b17, 0x000b7712},
      {0xc46671c9, 0x00000000}, {0x446ecf85, 0x7f800000},
      {0xc42534cd, 0x00000000}, {0x434c9fcf, 0x7f800000},
      {0xc4771b3c, 0x00000000}, {0xc3f6a000, 0x00000000},
      {0xc456c56a, 0x00000000}, {0x44240bcf, 0x7f800000},
      {0x4321b3de, 0x7f800000}, {0x430420db, 0x7f800000},
      {0xc40753b3, 0x00000000}, {0xc41de4f4, 0x00000000},
      {0x43a6c113, 0x7f800000}, {0xc3f52e75, 0x00000000},
      {0xc44e3b3b, 0x00000000}, {0xc45a5ecd, 0x00000000},
      {0x946bb841, 0x3f800000}, {0x3b3beb01, 0x3f804131},
      {0xf41e3c31, 0x00000000}, {0x9592d822, 0x3f800000},
      {0xfced5587, 0x00000000}, {0x5950b962, 0x7f800000},
      {0x3b649d2c, 0x3f804f54}, {0x74bd1d88, 0x7f800000},
      {0x9d727f24, 0x3f800000}, {0x7ad33ee6, 0x7f800000},
      {0x68260132, 0x7f800000}, {0xb80f65d8, 0x3f7ffe72},
      {0x28f1e112, 0x3f800000}, {0x8235860f, 0x3f800000},
      {0xd05ff6ef, 0x00000000}, {0xc5c7dcc8, 0x00000000},
      {0xe64858fe, 0x00000000}, {0xa5ac8251, 0x3f800000},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(Bits(WindowsExp2f(Float(row.x))), row.windows)
        << std::hex << row.x;
  }
}

// Arguments whose exact power of two lies about a millionth of a unit in the
// last place from a tie. Windows rounds them up, and a correctly rounded
// exp2f down.
TEST(WindowsMathExp2fTest, RoundsAsWindowsNearATie) {
  struct Case {
    uint32_t x;
    uint32_t windows;
    uint32_t correctly_rounded;
  };
  constexpr Case kCases[] = {
      {0x3a017b75, 0x3f800b39, 0x3f800b38},
      {0x3a27f813, 0x3f800e8f, 0x3f800e8e},
      {0x39d4b8f7, 0x3f800938, 0x3f800937},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(Bits(WindowsExp2f(Float(c.x))), c.windows) << std::hex << c.x;
    EXPECT_EQ(Bits(CorrectlyRounded(Float(c.x))), c.correctly_rounded)
        << std::hex << c.x;
  }
}

TEST(WindowsMathExp2fTest, GivesPowersOfTwoExactly) {
  for (int n = -149; n <= 127; ++n) {
    EXPECT_EQ(WindowsExp2f(static_cast<float>(n)), std::ldexp(1.0f, n)) << n;
  }
}

TEST(WindowsMathExp2fTest, HandlesTheEndsOfItsRange) {
  constexpr float kInfinity = std::numeric_limits<float>::infinity();

  EXPECT_EQ(Bits(WindowsExp2f(0.0f)), Bits(1.0f));
  EXPECT_EQ(Bits(WindowsExp2f(-0.0f)), Bits(1.0f));
  EXPECT_EQ(Bits(WindowsExp2f(kInfinity)), Bits(kInfinity));
  EXPECT_EQ(Bits(WindowsExp2f(-kInfinity)), Bits(0.0f));
  EXPECT_EQ(Bits(WindowsExp2f(128.0f)), Bits(kInfinity));
  EXPECT_EQ(Bits(WindowsExp2f(std::numeric_limits<float>::max())),
            Bits(kInfinity));
  // Just below 128 the result is still finite.
  EXPECT_EQ(Bits(WindowsExp2f(Float(0x42ffffff))), 0x7f7fffa7u);
  // Down to -150 the result rounds to the smallest subnormal, and from -150
  // it is +0.
  EXPECT_EQ(Bits(WindowsExp2f(Float(0xc315fffe))), 0x00000001u);
  EXPECT_EQ(Bits(WindowsExp2f(-150.0f)), 0x00000000u);
  EXPECT_EQ(Bits(WindowsExp2f(-std::numeric_limits<float>::max())),
            0x00000000u);
}

TEST(WindowsMathExp2fTest, GivesANaNBackQuietWithItsPayload) {
  EXPECT_EQ(Bits(WindowsExp2f(Float(0x7fc00000))), 0x7fc00000u);
  EXPECT_EQ(Bits(WindowsExp2f(Float(0xffc00000))), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsExp2f(Float(0x7f800001))), 0x7fc00001u);
  EXPECT_EQ(Bits(WindowsExp2f(Float(0xffa5a5a5))), 0xffe5a5a5u);
  EXPECT_EQ(Bits(WindowsExp2f(Float(0x7fffffff))), 0x7fffffffu);
}

// Subnormal results, results near one and the rest stay within one unit in
// the last place of the correctly rounded result.
TEST(WindowsMathExp2fTest, StaysWithinOneUnitOfTheCorrectlyRoundedResult) {
  int differences = 0;
  for (uint32_t bits = 0; bits < 0xffffffffu - 7919; bits += 7919) {
    const float value = Float(bits);
    if (!(value > -150.0f && value < 128.0f)) {
      continue;
    }
    const int32_t units = std::bit_cast<int32_t>(WindowsExp2f(value)) -
                          std::bit_cast<int32_t>(CorrectlyRounded(value));
    ASSERT_LE(std::abs(units), 1) << value;
    differences += units != 0;
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
