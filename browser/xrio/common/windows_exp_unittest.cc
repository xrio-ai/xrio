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

uint64_t ExpBits(uint64_t x) {
  return Bits(WindowsExp(Double(x)));
}

// Inputs whose exact result lies about 0.45 or 0.55 of the way between two
// doubles. Windows rounds them away from the nearer double, and a correctly
// rounded exp to it; the second column is the correctly rounded result, from
// an 80-digit evaluation.
TEST(WindowsMathExpTest, RoundsAsWindowsWhereACorrectlyRoundedExpDiffers) {
  struct Case {
    uint64_t x;
    uint64_t windows;
    uint64_t correctly_rounded;
  };
  constexpr Case kCases[] = {
      {0xc05b09c2b7cbf870, 0x362f515aefe1b9e8, 0x362f515aefe1b9e7},
      {0x4082953e02c62a5e, 0x758dfc7099042634, 0x758dfc7099042635},
      {0xc013aaec9f574b00, 0x3f7dfd51023fbc9a, 0x3f7dfd51023fbc99},
      {0x40591b8cf2b1dea8, 0x48fda983fe0a7ab8, 0x48fda983fe0a7ab9},
      {0xc0847873ce56f33b, 0x04defa5adc71a0a0, 0x04defa5adc71a09f},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(ExpBits(c.x), c.windows) << std::hex << c.x;
  }
}

TEST(WindowsMathExpTest, GivesOrdinaryValues) {
  EXPECT_EQ(Bits(WindowsExp(1.0)), 0x4005bf0a8b145769u);
  EXPECT_EQ(Bits(WindowsExp(-1.0)), 0x3fd78b56362cef38u);
  EXPECT_EQ(Bits(WindowsExp(0.5)), 0x3ffa61298e1e069cu);
  EXPECT_EQ(Bits(WindowsExp(10.0)), 0x40d5829dcf950560u);
  EXPECT_EQ(Bits(WindowsExp(-10.0)), 0x3f07cd79b5647c9bu);
  EXPECT_EQ(Bits(WindowsExp(100.0)), 0x48f3494a9b171bf5u);
}

// Below 2^-26 in magnitude the result is 1 + x, and below the smallest
// normal exactly 1.
TEST(WindowsMathExpTest, GivesOnePlusXForTinyArguments) {
  EXPECT_EQ(WindowsExp(0.0), 1.0);
  EXPECT_EQ(WindowsExp(-0.0), 1.0);
  EXPECT_EQ(WindowsExp(std::numeric_limits<double>::denorm_min()), 1.0);
  EXPECT_EQ(WindowsExp(-std::numeric_limits<double>::min()), 1.0);
  EXPECT_EQ(ExpBits(0x01a56e1fc2f8f359), 0x3ff0000000000000u);
  EXPECT_EQ(ExpBits(0x3e40000000000000), 0x3ff0000002000000u);
  EXPECT_EQ(ExpBits(0xbe40000000000000), 0x3feffffffc000000u);
  EXPECT_EQ(ExpBits(0x3e50000000000000), 0x3ff0000004000000u);
  // Just above 2^-26 the full evaluation takes over.
  EXPECT_EQ(ExpBits(0x3e50000000000001), 0x3ff0000004000001u);
}

TEST(WindowsMathExpTest, OverflowsAboveTheLargestArgument) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(ExpBits(0x4086280000000000), 0x7fdd422d2be5dc9bu);
  // 709.78271289338397, the largest argument with a finite result.
  EXPECT_EQ(ExpBits(0x40862e42fefa39ef), 0x7fefffffffffff2au);
  EXPECT_EQ(ExpBits(0x40862e42fefa39f0), Bits(kInfinity));
  EXPECT_EQ(WindowsExp(710.0), kInfinity);
  EXPECT_EQ(WindowsExp(std::numeric_limits<double>::max()), kInfinity);
}

// Results below the smallest normal are rounded once into a subnormal. Below
// -744.03460681327306 the result is the smallest subnormal, down to and
// including -745.13321910194111, and zero below that.
TEST(WindowsMathExpTest, GivesSubnormalsAndThenZero) {
  EXPECT_EQ(ExpBits(0xc086200000000000), 0x0017c8ab2288c9abu);
  // The logarithm of the smallest normal.
  EXPECT_EQ(ExpBits(0xc086232bdd7abcd2), 0x001000000000007cu);
  EXPECT_EQ(ExpBits(0xc087400000000000), 0x0000000000000002u);
  EXPECT_EQ(ExpBits(0xc0874046dfefd9d0), 0x0000000000000002u);
  EXPECT_EQ(ExpBits(0xc0874046dfefd9d1), 0x0000000000000001u);
  EXPECT_EQ(Bits(WindowsExp(-744.5)), 1u);
  EXPECT_EQ(ExpBits(0xc0874910d52d3051), 0x0000000000000001u);
  EXPECT_EQ(ExpBits(0xc0874910d52d3052), 0x0000000000000000u);
  EXPECT_EQ(Bits(WindowsExp(-745.5)), 0u);
  EXPECT_EQ(Bits(WindowsExp(-std::numeric_limits<double>::max())), 0u);
}

TEST(WindowsMathExpTest, HandlesInfinitiesAndNaNs) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(WindowsExp(kInfinity), kInfinity);
  EXPECT_EQ(Bits(WindowsExp(-kInfinity)), 0u);
  // A NaN comes back quiet, with its sign and payload.
  EXPECT_EQ(ExpBits(0x7ff8000000000000), 0x7ff8000000000000u);
  EXPECT_EQ(ExpBits(0x7ff0000000000001), 0x7ff8000000000001u);
  EXPECT_EQ(ExpBits(0xfff4000000000000), 0xfffc000000000000u);
  EXPECT_EQ(ExpBits(0x7ff8dead0000beef), 0x7ff8dead0000beefu);
  EXPECT_EQ(ExpBits(0xfff0000000000123), 0xfff8000000000123u);
}

// Rows of Windows' own results, evenly spaced through each class of inputs
// they were taken for: special values, inputs where other libraries
// disagree, random bit patterns, and random arguments from -745.2 to -708,
// from -1 to 1, within 2^-20 of zero and from -708 to 709.8.
TEST(WindowsMathExpTest, MatchesWindowsResults) {
  struct Row {
    uint64_t x;
    uint64_t windows;
  };
  constexpr Row kRows[] = {
      // special
      {0x8000000000000000, 0x3ff0000000000000},
      {0x8000000000000001, 0x3ff0000000000000},
      {0x3ff0000000000000, 0x4005bf0a8b145769},
      {0xc000000000000000, 0x3fc152aaa3bf81cc},
      {0x400921fb54442d18, 0x403724046eb09339},
      {0x3ff0000000000001, 0x4005bf0a8b14576b},
      {0xc340000000000000, 0x0000000000000000},
      {0x4010fef9db22d0e5, 0x405182430afd17e0},
      // mined
      {0x40707016472af944, 0x57a5a7bc1a082f0a},
      {0xbe4e947f651df300, 0x3feffffff85ae027},
      {0xc087408f4a152bb6, 0x0000000000000001},
      {0xc087411f1c38dc3c, 0x0000000000000001},
      {0xc086284df0a7af1f, 0x00086c412fabcc72},
      {0xc0862a37b5205033, 0x0006a19f3ef77774},
      {0xc0862d273f378d8b, 0x0004982c44179b6e},
      {0xc08745f01f7580e6, 0x0000000000000001},
      {0xc0862cf44b17c8d6, 0x0004b5cd8419b96c},
      {0xc08624cdebeac6f4, 0x000d0bb3e364227e},
      {0x40532ec780dd3fb0, 0x46d9faded800facd},
      {0xc087451f3b94087a, 0x0000000000000001},
      {0xc086249eecbc0227, 0x000d593a26859c80},
      {0xc08627256be440a7, 0x0009bc2db20e1f2a},
      {0xc08740c0c0d8a829, 0x0000000000000001},
      {0xc08746cb0f6d7d86, 0x0000000000000001},
      {0x3e4d1d151a0e9480, 0x3ff0000003a3a2a3},
      {0xc087452f67fe1df0, 0x0000000000000001},
      {0xbfab255243d34820, 0x3fee58fb06221821},
      {0xc0862595a2fb09a5, 0x000bd56674d9b85c},
      {0xbfb2914fd0ef2dd0, 0x3fedc2df27085cec},
      {0xc05db300611f8018, 0x3538758cd9088a9f},
      {0x3fd8e8714dfa5ab0, 0x3ff79ccc45f19156},
      {0x407c3565b82f2168, 0x68a1a81510879cd0},
      // bits
      {0xdcf4bb99f4bea973, 0x0000000000000000},
      {0x4439dbdf1f55cb5f, 0x7ff0000000000000},
      {0x572c1da4b60b29c1, 0x7ff0000000000000},
      {0xfb207ad051f88e0e, 0x0000000000000000},
      {0x127c6ffdb74a6110, 0x3ff0000000000000},
      {0x2dce4fb977ccad4e, 0x3ff0000000000000},
      {0xa9264355f5864e7a, 0x3ff0000000000000},
      {0x8dcfce74158eb2c4, 0x3ff0000000000000},
      {0xec0c0c2a45def39f, 0x0000000000000000},
      {0x7572e2f8777f4916, 0x7ff0000000000000},
      {0x91b6308e4a127ada, 0x3ff0000000000000},
      {0x17ffd383252cb205, 0x3ff0000000000000},
      {0x0431f26821c818bb, 0x3ff0000000000000},
      {0x0fdae5505f0c2740, 0x3ff0000000000000},
      {0xae523257742b8118, 0x3ff0000000000000},
      {0x12e089fd5c57f622, 0x3ff0000000000000},
      {0xab9b720ff47c4145, 0x3ff0000000000000},
      {0x074f37085e15836a, 0x3ff0000000000000},
      {0x57e24f5d05fe5b31, 0x7ff0000000000000},
      {0x0ac051b9861b6815, 0x3ff0000000000000},
      {0x87b91b85971343bd, 0x3ff0000000000000},
      {0x4903e27ebab79bfc, 0x7ff0000000000000},
      {0x96a939b9789831b6, 0x3ff0000000000000},
      {0x9defe627bcf8931d, 0x3ff0000000000000},
      // range-0
      {0xc086e5a66c160149, 0x000000000001e72e},
      {0xc08659dec173a80a, 0x00000465103f3641},
      {0xc086652aae8ac6e9, 0x000001121b9809c6},
      {0xc0868808751356dd, 0x0000000382372c00},
      {0xc0871b51a6403e92, 0x0000000000000098},
      {0xc0872734129207f2, 0x0000000000000022},
      {0xc0873072e38d22a2, 0x000000000000000b},
      {0xc086cd2cf6c4a2aa, 0x0000000000288f26},
      {0xc086bc7f7f47eb73, 0x0000000001462f2e},
      {0xc0862521b3bde65f, 0x000c85d65a2bb12f},
      {0xc086310724f0584d, 0x0002d4a7ca5bbb74},
      {0xc0874612e89b4317, 0x0000000000000001},
      {0xc086adbd5b715ba7, 0x00000000080fb419},
      {0xc086639a38111c34, 0x0000014d4e3e18f5},
      {0xc0872b67a285220e, 0x0000000000000014},
      {0xc0869609abb6b645, 0x000000009bfe76b8},
      {0xc0868241712a51d0, 0x000000073957af79},
      {0xc086abe121a32d09, 0x000000000a2bf665},
      {0xc087371df38616fe, 0x0000000000000005},
      {0xc0865933f74c197d, 0x000004c6e8d3a1c9},
      {0xc0873f3955724ebf, 0x0000000000000002},
      {0xc0872eaf61057afc, 0x000000000000000e},
      {0xc086da6fea6f80ff, 0x000000000007bace},
      {0xc086fbc99c22b8a8, 0x0000000000001e9d},
      // range-1
      {0xbfec3f77c1ea355e, 0x3fda79283ade195a},
      {0x3f9cecbd08811c40, 0x3ff075593dc06056},
      {0x3fe529a0c5514d40, 0x3ffeff780328237c},
      {0x3fe45322ef1e08a8, 0x3ffe3263f932577e},
      {0xbfdf065e74f8b944, 0x3fe3b4fbb764e31c},
      {0xbfebe970c518f078, 0x3fdac0b39ee26163},
      {0x3fe2500e47fdf924, 0x3ffc5b4ca55c11ed},
      {0xbfd62c57c8353ec8, 0x3fe6a14c14b621bf},
      {0x3fed0f523b24ca58, 0x4003d6566fdc662c},
      {0xbfae06dfcca945c0, 0x3fee2d62faecc6f6},
      {0xbfe154ab62c62dfa, 0x3fe29e4f61df6939},
      {0xbfbb5a90d6a8fc30, 0x3fecc1d25092d8ab},
      {0x3fdb035b8ac59bd0, 0x3ff866ef290410ef},
      {0x3fdf5615dadfc0ac, 0x3ffa1b7d1fdf1cce},
      {0xbfcf8d9221c4a7c0, 0x3fe902411ca649bb},
      {0xbfed7fc4d8163b60, 0x3fd97549ecd03aea},
      // range-2
      {0xbe8428f26338e870, 0x3fefffffaf5c36d9},
      {0x3e843520dca172a0, 0x3ff00000286a41ec},
      {0xbea993d567427a14, 0x3feffffe66c2b3c5},
      {0xbe9a6c836c8f9d4c, 0x3fefffff2c9be756},
      {0x3eaed98150bc0f5a, 0x3ff00000f6cc11f5},
      {0xbe9149ce77461bc8, 0x3fefffff75b18d71},
      {0xbe92d3d8e6f8ef0c, 0x3fefffff69613a2b},
      {0xbea05d87fe2566b8, 0x3feffffefa27844d},
      // range-3
      {0xc068b3608100d2e8, 0x2e1e2dde607fd287},
      {0xc07dc1c2628dabbd, 0x15015eb839e60819},
      {0xc05f5b50448039e0, 0x34a088da932af886},
      {0xc07db1c95df9be58, 0x1517916cd538a3b3},
      {0xc0673e6bf5c40c94, 0x2f2a89360a1f7e01},
      {0x4081b69c49c403e6, 0x730b0c93aae91488},
      {0x406e83d5de1f9ae4, 0x55f24235d4c28b07},
      {0x4069b3d4e9b79650, 0x52790c17e5c6b459},
      {0xc05752b2f0f4d3a8, 0x37853a2df8a3303e},
      {0xc07e360f8f45c3bf, 0x1458cac21dfaf022},
      {0xc06b0bef2920fe9e, 0x2c6ca32963fa3f25},
      {0x407526f0eda1dabc, 0x5e731dfc7891ed71},
      {0x40718fd84e9e652c, 0x5944de992bec9cfa},
      {0x4057b1d0b155ada0, 0x487aa764ba472a29},
      {0xc081620c1997a488, 0x0dc68205fa2d4262},
      {0xc071e49c379b3337, 0x261f6b05325aa459},
      {0xc053ef6add10c550, 0x38bf1611b31e8adb},
      {0xc0416226afe8a6c0, 0x3cccaebc4a536fcb},
      {0xc0733aa81a8b3aa4, 0x24318799b0f859a5},
      {0xc0669feacce4faa4, 0x2f9d5cf25f18b76b},
      {0xc081a749c945850f, 0x0d00101a69586c3d},
      {0x405bbd01cce8ac50, 0x49f0d0a78fa33e4c},
      {0x407f17cb5019ac84, 0x6cca6545d007628c},
      {0xc08262ea201c47de, 0x0ae1ff54057fa1bd},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(ExpBits(row.x), row.windows) << std::hex << row.x;
  }
}

// Where the result is normal, it stays within one unit in the last place of
// the platform's exp, which is itself within about half a unit of the exact
// result. Windows' own exp may agree with it everywhere, so no difference is
// required.
TEST(WindowsMathExpTest, StaysWithinOneUnitOfThePlatformsExp) {
  for (double x = -708.0; x < 709.0; x += 0.0123456789) {
    const int64_t units = std::bit_cast<int64_t>(WindowsExp(x)) -
                          std::bit_cast<int64_t>(std::exp(x));
    ASSERT_LE(std::llabs(units), 1) << x;
  }
}

}  // namespace
}  // namespace xrio
