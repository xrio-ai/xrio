// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t HypotBits(uint64_t x, uint64_t y) {
  return Bits(WindowsHypot(Double(x), Double(y)));
}

constexpr double kInfinity = std::numeric_limits<double>::infinity();

TEST(WindowsMathHypotTest, GivesExactResultsExactly) {
  EXPECT_EQ(WindowsHypot(3.0, 4.0), 5.0);
  EXPECT_EQ(WindowsHypot(-3.0, 4.0), 5.0);
  EXPECT_EQ(WindowsHypot(5.0, -12.0), 13.0);
  EXPECT_EQ(WindowsHypot(1.0, 0.0), 1.0);
  // The two smallest subnormals of a 3, 4, 5 triangle.
  EXPECT_EQ(HypotBits(0x0000000000000003, 0x0000000000000004),
            0x0000000000000005u);
}

// A style sheet's hypot(a, b) is computed as hypot(hypot(0, a), b), so the
// first call must give |a| bit for bit.
TEST(WindowsMathHypotTest, GivesTheMagnitudeBesideAZero) {
  EXPECT_EQ(HypotBits(0x0000000000000000, 0xc004000000000000),
            0x4004000000000000u);
  EXPECT_EQ(HypotBits(0x8000000000000000, 0x3fb999999999999a),
            0x3fb999999999999au);
  EXPECT_EQ(HypotBits(0xbfb999999999999a, 0x8000000000000000),
            0x3fb999999999999au);
  EXPECT_EQ(HypotBits(0x0000000000000000, 0x8000000000000001),
            0x0000000000000001u);
  EXPECT_EQ(HypotBits(0x8000000000000000, 0x8000000000000000),
            0x0000000000000000u);
}

// Squaring and adding in plain double arithmetic rounds these one unit in the
// last place away from the correctly rounded result, which the bits after
// each case give.
TEST(WindowsMathHypotTest, RoundsAsWindowsWhereTheCorrectResultDiffers) {
  // pi and pi / 2: correctly rounded 0x400c196908691da6.
  EXPECT_EQ(HypotBits(0x400921fb54442d18, 0x3ff921fb54442d18),
            0x400c196908691da7u);
  // pi and 2.05: correctly rounded 0x400e029f481d7f07.
  EXPECT_EQ(HypotBits(0x400921fb54442d18, 0x4000666666666666),
            0x400e029f481d7f08u);
  // The double after 1 and -1.4: correctly rounded 0x3ffb87065d24cee4.
  EXPECT_EQ(HypotBits(0x3ff0000000000001, 0xbff6666666666666),
            0x3ffb87065d24cee3u);
  // 0.5 and -1.4: correctly rounded 0x3ff7c9244a4fb68b.
  EXPECT_EQ(HypotBits(0x3fe0000000000000, 0xbff6666666666666),
            0x3ff7c9244a4fb68cu);
}

TEST(WindowsMathHypotTest, ScalesLargeArgumentsAndOverflowsOnlyWhenDue) {
  EXPECT_EQ(HypotBits(0x7e37e43c8800759c, 0x7e37e43c8800759c),
            0x7e40e4d50f99b211u);
  EXPECT_EQ(HypotBits(0x7fdfffffffffffff, 0x7fdfffffffffffff),
            0x7fe6a09e667f3bccu);
  EXPECT_EQ(HypotBits(0x7fe6a09e667f3bcc, 0x7fe6a09e667f3bcc),
            0x7fefffffffffffffu);
  EXPECT_EQ(WindowsHypot(Double(0x7fe6a09e667f3bcd), Double(0x7fe6a09e667f3bcd)),
            kInfinity);
  EXPECT_EQ(WindowsHypot(std::numeric_limits<double>::max(),
                         -std::numeric_limits<double>::max()),
            kInfinity);
  // Exponents on each side of the cut-off for scaling down.
  EXPECT_EQ(HypotBits(0x5f2fffffffffffff, 0x5f30000000000000),
            0x5f36a09e667f3bccu);
}

TEST(WindowsMathHypotTest, ScalesSmallArgumentsAndRoundsSubnormalResults) {
  EXPECT_EQ(HypotBits(0x0170000000000000, 0x0170000000000000),
            0x0176a09e667f3bcdu);
  EXPECT_EQ(HypotBits(0x000fffffffffffff, 0x0010000000000000),
            0x0016a09e667f3bccu);
  EXPECT_EQ(HypotBits(0x2070000000000000, 0x206fffffffffffff),
            0x2076a09e667f3bccu);
  // 2^-1074 times the square root of 2 and of 18: 1.41 and 4.24 round to 1
  // and 4.
  EXPECT_EQ(HypotBits(0x0000000000000001, 0x8000000000000001),
            0x0000000000000001u);
  EXPECT_EQ(HypotBits(0x0000000000000003, 0x0000000000000003),
            0x0000000000000004u);
}

TEST(WindowsMathHypotTest, IgnoresAnArgumentTooSmallToCount) {
  // 54 binades apart the smaller still enters the sum; 55 apart it does not.
  EXPECT_EQ(WindowsHypot(1.0, std::ldexp(1.0, -54)), 1.0);
  EXPECT_EQ(WindowsHypot(1.0, std::ldexp(1.0, -55)), 1.0);
  EXPECT_EQ(WindowsHypot(-std::ldexp(1.0, 900), 1.0), std::ldexp(1.0, 900));
}

TEST(WindowsMathHypotTest, GivesInfinityEvenBesideANaN) {
  const double nan = std::numeric_limits<double>::quiet_NaN();
  EXPECT_EQ(WindowsHypot(kInfinity, 1.0), kInfinity);
  EXPECT_EQ(WindowsHypot(1.0, -kInfinity), kInfinity);
  EXPECT_EQ(WindowsHypot(-kInfinity, nan), kInfinity);
  EXPECT_EQ(WindowsHypot(nan, kInfinity), kInfinity);
  EXPECT_EQ(HypotBits(0x7ff0000000000001, 0xfff0000000000000),
            0x7ff0000000000000u);
}

TEST(WindowsMathHypotTest, GivesBackANaNQuietWithItsSignAndPayload) {
  EXPECT_EQ(HypotBits(0x7ff0000000000001, 0x3ff0000000000000),
            0x7ff8000000000001u);
  EXPECT_EQ(HypotBits(0x0000000000000000, 0xfff8000000abcdef),
            0xfff8000000abcdefu);
  EXPECT_EQ(HypotBits(0x7fefffffffffffff, 0x7ff4000000000000),
            0x7ffc000000000000u);
  // Of two NaNs, the first argument's, as Windows gives it.
  EXPECT_EQ(HypotBits(0xfff0000000beef00, 0x7ff8000000000123),
            0xfff8000000beef00u);
  EXPECT_EQ(HypotBits(0x7ff8000000000123, 0xfff0000000beef00),
            0x7ff8000000000123u);
}

// Rows of Windows' own results: argument pairs of every kind (zeros,
// infinities, NaNs, extremes, random bit patterns, numbers up to 1000 and
// from 1e-300 to 1e300), most of them where an extra-precision hypot rounds
// the other way, and the pairs of two NaNs.
struct TableRow {
  uint64_t x;
  uint64_t y;
  uint64_t expected;
};

constexpr TableRow kWindowsResults[] = {
    {0x0000000000000000, 0x7ff0000000000000, 0x7ff0000000000000},
    {0x7ff0000000000000, 0xffefffffffffffff, 0x7ff0000000000000},
    {0x7ff0000000000000, 0x3ff0000000000001, 0x7ff0000000000000},
    {0xfff0000000000000, 0x7ff0000000000000, 0x7ff0000000000000},
    {0xfff0000000000000, 0xc008000000000000, 0x7ff0000000000000},
    {0xfff0000000000000, 0x3ee4f8b588e368f1, 0x7ff0000000000000},
    {0x7ff8000000000000, 0x7ff8000000000000, 0x7ff8000000000000},
    {0x7ff8000000000000, 0xffefffffffffffff, 0x7ff8000000000000},
    {0x7ff8000000000000, 0x3ff0000000000001, 0x7ff8000000000000},
    {0x0000000000000001, 0x7ff8000000000000, 0x7ff8000000000000},
    {0x3ff0000000000000, 0x7ff0000000000000, 0x7ff0000000000000},
    {0xc000000000000000, 0xfff0000000000000, 0x7ff0000000000000},
    {0x400921fb54442d18, 0x7ff8000000000000, 0x7ff8000000000000},
    {0x400921fb54442d18, 0x3ff921fb54442d18, 0x400c196908691da7},
    {0xc00921fb54442d18, 0x3ff921fb54442d18, 0x400c196908691da7},
    {0x3ff921fb54442d18, 0x400921fb54442d18, 0x400c196908691da7},
    {0x3ff921fb54442d18, 0x3fefffffffffffff, 0x3ffdcb250f1c7c67},
    {0x3fefffffffffffff, 0x3ff921fb54442d18, 0x3ffdcb250f1c7c67},
    {0x3ff0000000000001, 0xbff6666666666666, 0x3ffb87065d24cee3},
    {0x40862e42fefa39ef, 0x7ff0000000000000, 0x7ff0000000000000},
    {0xc0874910d52d3051, 0x4005bf0a8b145769, 0x4087491afcb2d947},
    {0xc0874910d52d3051, 0xbff6666666666666, 0x4087491386b854c6},
    {0x43e0000000000000, 0xfff0000000000000, 0x7ff0000000000000},
    {0x4010fef9db22d0e5, 0x4019c5a1cac08312, 0x401edf25c189724a},
    {0x4019c5a1cac08312, 0x4010fef9db22d0e5, 0x401edf25c189724a},
    {0x4000666666666666, 0xc00921fb54442d18, 0x400e029f481d7f08},
    {0x4000666666666666, 0xbff6666666666666, 0x4003dc089edeaaf3},
    {0xbff6666666666666, 0xc0874910d52d3051, 0x4087491386b854c6},
    {0xecc885f57c28fd54, 0xec188c45acbfd8de, 0x6cc885f5ad4e2c1d},
    {0x1c5f771115a9c2c6, 0x9d2764c9bd7dfb29, 0x1d2764c9c2c8438c},
    {0xec8680f1e625be0b, 0x6b1405582fab363e, 0x6c8680f1e625be2e},
    {0x9e673c3604c6854b, 0x1cd6f70692e364e6, 0x1e673c3604c6854d},
    {0x8bcc7b8f1ac07910, 0x8a714f91c5de30d6, 0x0bcc7b8f1ac07a60},
    {0xa010c5a6448d7a34, 0x1fe4d52224c344d4, 0x2010f917ebb5d813},
    {0x7ff0d7f713c441b7, 0xfffbd9b68d23596b, 0x7ff8d7f713c441b7},
    {0x35f18d5ac372e3f6, 0xb70138bf2c745f73, 0x370138bf2c769be5},
    {0x556285559726e445, 0x563a2544f97c1d41, 0x563a2544fb1ff196},
    {0xdf1b2438508d2f16, 0x60292d64ffe2c7c2, 0x60292d64ffe6700a},
    {0xfff746495ef3932f, 0xfffb185b28dd1941, 0xffff46495ef3932f},
    {0xf3e906c7612c1824, 0xf3541aa596d351ad, 0x73e906c965f7c00e},
    {0xe2da3f4581305139, 0x61df834cb4be6533, 0x62da3f4581433c1b},
    {0xd9d11cbc6ced5d98, 0x59bb5391cb9597c1, 0x59d26cef4733688d},
    {0x3fa09b5d1491d82c, 0xc1188601cfd25210, 0x41188601cfd25226},
    {0x46bddfd2011c23aa, 0xc5126364239be3d0, 0x46bddfd2011c23ab},
    {0x63a375f0f48843b1, 0xe388ef719c45a5cc, 0x63a46f4d111d4a31},
    {0x36d309bc00f67c66, 0xb83c84181b30de71, 0x383c84181b30ded6},
    {0x251b2a07aa722059, 0xa57dfd1f51eb7bc2, 0x257dfde427bfe4c0},
    {0x3b449e174411550d, 0x3a1f5e3179548b95, 0x3b449e174411b480},
    {0x5409722fdeea2fa2, 0xd2909a80b387c764, 0x5409722fdeea2fb7},
    {0x3d8619ee7dbd92a0, 0xbf2c89d2e7e4e13a, 0x3f2c89d2e7e4e13b},
    {0xb04c8b2c035af5ad, 0x2fbdad456b4d61f1, 0x304c8b2fdeb7199e},
    {0x0d59160864218ea8, 0x8cf9ea9e7f081174, 0x0d5916de92802ca3},
    {0x7205995a60b9e66f, 0x705d7899be3bbacd, 0x7205995a60b9e670},
    {0xf7537b85de896583, 0x779edbe2cac2437f, 0x779ee2089806c97a},
    {0x9751d54719117c31, 0x9795154fcd036a8d, 0x17951cd93523c95f},
    {0x32a7eac351cbbf77, 0x33eba20e9da59519, 0x33eba20e9da59f72},
    {0x40753a6afbe17c18, 0xc07260f192843d8c, 0x407c14247b1ab741},
    {0x40860585e5a9ea28, 0x404f58ad4c26a4c0, 0x40861bc9f6ed8edc},
    {0xc07e73436c98db20, 0x40593443aeb6fce0, 0x407f1868bbf823fa},
    {0x40404afbc3f4a980, 0x40842c60b254cefc, 0x408432f3f63c41c0},
    {0x4083028f70be3a36, 0xc020ccd635f6c880, 0x40830306364f273a},
    {0xc082e7eddc1040d8, 0x40871475fb37449e, 0x408dd5b946ba4a9e},
    {0x407b07912524ce00, 0xc08d6a22617f4417, 0x40902f759d856a32},
    {0x408c0ba79bffc53a, 0xc0890f1fda1ee6cf, 0x4092ce1323b05366},
    {0x406073ce44a65b60, 0x405930f60bd087d0, 0x4064b8648b209c5b},
    {0xc0857cc66502d9e2, 0x40089d9449ef6e00, 0x40857cd47e79b910},
    {0xc079418b125bfd2a, 0x407b4e0ee05e583c, 0x408298e2f31a5375},
    {0x407d2aecd4163ca8, 0x4086b7c210e40e30, 0x408afefd793343c8},
    {0x407662200182f52c, 0x40765fb6aa44e968, 0x407fa5ea5fa69818},
    {0x40829ba890bb0896, 0xc08b4aac923a5ed9, 0x409084100d7c2b31},
    {0xc08c251ff7c9cf02, 0xc06d94def2a43a90, 0x408d19b45d0c309a},
    {0xc078b2379fc415f0, 0x408431dd4f01e544, 0x4087abb63619dfe0},
    {0xc08de0177abe3667, 0xc08a08fc0aa151d4, 0x4093d05c0bbe2c2c},
    {0x4083b110089c0824, 0x408ed311c64c4142, 0x409249ea1522f9f5},
    {0x40706dde1fd4c6a0, 0xc065046adaa0c7b4, 0x407380a62ff97562},
    {0x4071af26a847ac00, 0x40831cb91867fb24, 0x40850ef7414f483a},
    {0xc088803beb6a5e8e, 0x40808a999fe2ae3e, 0x408d8fe070e2dc6b},
    {0xc07ce96704e398a2, 0xc0831d723f67a7b1, 0x4087f73a0522963a},
    {0x405b4bea26776970, 0x4083a451b014b0dc, 0x4083ef9fb558345d},
    {0x405577851b7de6c0, 0x40777bbf6b5ea408, 0x407816bceaaad3d9},
    {0x7e2a973156fb19ee, 0x7e1d4d3eef5e3e25, 0x7e2e5c117a29f1ea},
    {0x7ddb6bd374fb678f, 0x7e1862e3dc3f7e6e, 0x7e187249b9b47fb6},
    {0x7e3012890c8feb29, 0x7e33400a0684ccec, 0x7e3913e382d14d3b},
    {0x7e2a320f19af9db3, 0x7e32511c1e75572c, 0x7e3684985f4ebf02},
    {0x7e2efc8433244d1d, 0x7e35c0c9f81a4282, 0x7e3ab4db680dc90d},
    {0x7e245724a568b0b9, 0x7deb77456781adde, 0x7e2469a76e23e4fc},
    {0x7e2a7b2d75a86f21, 0x7e135d3e2c687b17, 0x7e2c3216dae6ef67},
    {0x7e35cdb6fad87796, 0x7e1699140a1141f0, 0x7e36860aa454f92a},
    {0x7df09e0d185456b1, 0x7e2af60b6f77d506, 0x7e2b0a7f9db406a6},
    {0x7e23ce621c47f4ad, 0x7e36d5cb95d9eaaf, 0x7e38e3da87ba3bb1},
    {0x7dab0cb437125faa, 0x7e30f0e02025dfa6, 0x7e30f0e5863b5e10},
    {0x7e3579325dba7b8a, 0x7e0170475e69b431, 0x7e359572ac166bb2},
    {0x7e251871d4ad6fb9, 0x7e309b6e2c387bc4, 0x7e33ac74043fd000},
    {0x7e2ac8a5d262b8db, 0x7e102e3f4937f3c2, 0x7e2bfa9f8aa6daf7},
    {0x7e2d178cd0ec036d, 0x7e21ae9d0f50c5a7, 0x7e3105a4c49d19b1},
    {0x7e3425fae2c92120, 0x7e22e3868beb55b4, 0x7e36408500380d91},
    {0x7e300be0679578f4, 0x7e1a6bae225eb74e, 0x7e315a47f0ad342b},
    {0x7e24e2052d720cc9, 0x7e221ead6ed53dc0, 0x7e2ba5f11d903558},
    {0x7e20f4606222489b, 0x7e211667a61f602b, 0x7e281253f6c077b0},
    {0x7e2e7c3d6f1c866d, 0x7e10762f84750f7c, 0x7e2f93aff85bf82b},
    {0x7e37ad54ede6046a, 0x7e2869e87f6bca42, 0x7e3aa3769fe496f1},
    {0x7e340865dd1f662e, 0x7e07f1760d4a264b, 0x7e344150de68048c},
    {0x7e1a5f0e78fcedfb, 0x7e0a203b3cbac3c0, 0x7e1d6dea389fb438},
    {0x7e2ec21536476fe3, 0x7e29ac94bd29c3d0, 0x7e34085a44be7157},
    {0x40722dd9b818d494, 0x4064bcc83bf97da8, 0x4074ed9f4bc5a078},
    {0x4078565d9e8101f0, 0xc08a89b480565001, 0x408d31dfc02021dc},
    {0x7e1eeb8e13d0eb21, 0x7e25a6a006ca960d, 0x7e2a9aa18e9b8d24},
    {0x407ed116d79210e4, 0xc08a44195bf2b6ec, 0x408e73b33b16013b},
    {0xc0764f56793a668c, 0x407bb81c901bf80c, 0x4081ca82179f88c1},
    {0xc08659cc866563eb, 0x4083c082572e9974, 0x408dd3eb68d85d63},
    {0x40798268b3647940, 0xc085d9b0effaa8c8, 0x40894cf46239dad1},
    {0x4068914a4cb76cc8, 0xc07bd317ef1c9fe4, 0x407e6a59b91b5dec},
    {0x40750b075729b248, 0xc0872e81a8513dc8, 0x4089752932ab3eaf},
    {0xc05e730751480c90, 0xc06a2d1c42e62ac8, 0x406e4820ed75d3af},
    {0xc085a723f2021dfa, 0x407cf4ebcce64ba8, 0x408a0c26feb08e78},
    {0x40869476536cab1c, 0xc084179aa411ce2b, 0x408e3998cffe923b},
    {0x4087b7a112a08cac, 0xc06fa66e3692d030, 0x4089009b56adb68f},
    {0x7e35e15720f1d2df, 0x7e3530056642b0d5, 0x7e3e751db48945e7},
    {0xc075e619a71396dc, 0xc080848205778464, 0x4083d13378158130},
    {0x7e1b543c1fe5ea54, 0x7e238b2523b375e0, 0x7e27d8c6938c0beb},
    {0x7e16fe599ba65e72, 0x7e30ef4b869695f9, 0x7e31e23f6e6f1b0b},
    {0xc04e1ac0122fe8d0, 0xc059eefc95108970, 0x405dfc3d28bbd872},
    {0x40783cca50d6b43c, 0x408a475f1d036906, 0x408cf043b8ab4484},
    {0xc07e154c5e4ad4fc, 0xc07f0b96229cf0ea, 0x40859d66c54edc3b},
    {0x408f14eb61575e70, 0x405c93e9c98e7510, 0x408f494c56a64457},
    {0x7e0e2618c4f4482c, 0x7dfcb3fee5f975f5, 0x7e10b1f850e754ea},
    {0xc08847dde309a851, 0xc0839113c291645e, 0x408f2ef90516cd0f},
    {0x406895be44c0e8b8, 0xc067b568583202cc, 0x407113c0e15084c2},
};

TEST(WindowsMathHypotTest, MatchesWindowsResults) {
  for (const TableRow& row : kWindowsResults) {
    EXPECT_EQ(HypotBits(row.x, row.y), row.expected)
        << std::hex << row.x << " " << row.y;
  }
}

// Across the binades, the result stays within two units in the last place of
// the system's hypot, which is within one of the correctly rounded result.
// Windows' own hypot agrees with it everywhere, so no difference is required.
TEST(WindowsMathHypotTest, StaysCloseToTheSystemHypot) {
  uint64_t state = 0x9e3779b97f4a7c15;
  for (int i = 0; i < 200000; ++i) {
    state = state * 6364136223846793005u + 1442695040888963407u;
    const uint64_t exponent = (state >> 33) % 2046;
    const uint64_t other = exponent + (state >> 13) % 41 - 20;
    const double x = Double((exponent << 52) | (state & 0x000fffffffffffff));
    const double y = Double(((other % 2046) << 52) |
                            ((state * 31) & 0x000fffffffffffff));
    const double expected = std::hypot(x, y);
    const double actual = WindowsHypot(x, y);
    if (std::isinf(expected)) {
      EXPECT_TRUE(std::isinf(actual)) << x << " " << y;
      continue;
    }
    const int64_t units =
        std::bit_cast<int64_t>(actual) - std::bit_cast<int64_t>(expected);
    ASSERT_LE(std::llabs(units), 2) << x << " " << y;
  }
}

}  // namespace
}  // namespace xrio
