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

uint64_t AcosBits(uint64_t x) {
  return Bits(WindowsAcos(Double(x)));
}

constexpr uint64_t kPi = 0x400921fb54442d18;
constexpr uint64_t kPiBy2 = 0x3ff921fb54442d18;

TEST(WindowsMathAcosTest, GivesTheEndsOfItsDomainExactly) {
  EXPECT_EQ(AcosBits(Bits(1.0)), Bits(0.0));
  EXPECT_EQ(AcosBits(Bits(-1.0)), kPi);
  EXPECT_EQ(AcosBits(Bits(0.0)), kPiBy2);
  EXPECT_EQ(AcosBits(Bits(-0.0)), kPiBy2);
}

// Below 2^-56 on either side, subnormals among them, the result rounds to
// pi/2.
TEST(WindowsMathAcosTest, GivesHalfOfPiForTinyArguments) {
  for (const uint64_t x :
       {0x0000000000000001ull, 0x8000000000000001ull, 0x000fffffffffffffull,
        0x0010000000000000ull, 0x3c6fffffffffffffull, 0xbc6fffffffffffffull}) {
    EXPECT_EQ(AcosBits(x), kPiBy2) << std::hex << x;
  }
}

// An argument out of [-1, 1] gives the x64 default NaN, its sign bit set.
TEST(WindowsMathAcosTest, GivesTheDefaultNanOutOfItsDomain) {
  constexpr uint64_t kDefaultNan = 0xfff8000000000000;
  for (const uint64_t x :
       {0x3ff0000000000001ull, 0xbff0000000000001ull, 0x4000000000000000ull,
        0x7fefffffffffffffull, 0xffefffffffffffffull, 0x7ff0000000000000ull,
        0xfff0000000000000ull}) {
    EXPECT_EQ(AcosBits(x), kDefaultNan) << std::hex << x;
  }
}

// A NaN comes back quiet, with its sign and its payload.
TEST(WindowsMathAcosTest, KeepsANansSignAndPayload) {
  EXPECT_EQ(AcosBits(0x7ff8000000000000), 0x7ff8000000000000u);
  EXPECT_EQ(AcosBits(0xfff8000000000000), 0xfff8000000000000u);
  EXPECT_EQ(AcosBits(0x7ff0000000000001), 0x7ff8000000000001u);
  EXPECT_EQ(AcosBits(0xfff4000000abcdef), 0xfffc000000abcdefu);
  EXPECT_EQ(AcosBits(0x7ffc0000deadbeef), 0x7ffc0000deadbeefu);
  EXPECT_EQ(AcosBits(0xfff5fa2236853d72), 0xfffdfa2236853d72u);
  EXPECT_EQ(AcosBits(0x7ff19a20d5ab267f), 0x7ff99a20d5ab267fu);
}

// Windows' results bit for bit on each path, the polynomial below 1/2 and the
// transform from 1/2 up, on each side. The second of each pair is an input on
// which leaving the multiply-adds unfused changes the result; the last group
// are inputs on which fusing 2 c + 2 y u on 2 c instead would, then inputs on
// which leaving them unfused would, one on each path.
TEST(WindowsMathAcosTest, GivesWindowsResultsOnEachPath) {
  struct Case {
    uint64_t x;
    uint64_t acos;
  };
  constexpr Case kCases[] = {
      {0x3fd0c0eb252e95d2, 0x3ff4e51cc5b895be},
      {0x3fdffffffffbac03, 0x3ff0c152382eb33e},
      {0x3ecf837b19707512, 0x3ff921f763d4c9ea},
      {0x3fdffffffff5136b, 0x3ff0c15238309ab3},
      {0xbfcc5e7e02bf3a2c, 0x3ffcb5650bff0822},
      {0xbfb1244b4285f7c6, 0x3ffa34749b73a75a},
      {0xbd92ee362e0d74a1, 0x3ff921fb544478d1},
      {0xbfdf71d9c3e17b62, 0x4000acdcc20330ec},
      {0x3fe7f98593c54eff, 0x3fe72a6d2d1bd384},
      {0x3fe63819f5aa59c2, 0x3fe9b47d46bdc288},
      {0x3feffffd82056304, 0x3f59421c87e48473},
      {0x3fe00000000e3b0d, 0x3ff0c15238253c15},
      {0xbfed274b5928e2e2, 0x4005bb9f05e95331},
      {0xbfe7ee2f2ae1403c, 0x40035319cd33f085},
      {0xbfefffffffffffe6, 0x400921fb4a117a69},
      {0xbfe0bfddca6d4c06, 0x4000f9278e5289f0},
      {0x3fe6263401b56ccc, 0x3fe9cd5300ba7b31},
      {0x3fe02235474628ca, 0x3ff0ad8b2019541e},
      {0x3fe38743542f19e0, 0x3fed42cf73f1c588},
      {0x3feb85319f23f140, 0x3fe122e3c0bea7dd},
      {0x3fe6803ab72e8988, 0x3fe94fa9004bb170},
      {0x3fdcdf854aeeeeac, 0x3ff1a4de52cf0378},
      {0xbfddf00449c21830, 0x400075e5e6e5df92},
      {0x3fe7220285cab938, 0x3fe868e36e9b192e},
      {0xbfe05037f4e8360f, 0x4000d88e0b9ea777},
  };
  for (const Case& c : kCases) {
    EXPECT_EQ(AcosBits(c.x), c.acos) << std::hex << c.x;
  }
}

// Every path stays within one unit in the last place of the system's acos.
TEST(WindowsMathAcosTest, StaysWithinOneUnitOfTheSystemsResult) {
  for (uint64_t bits = 0x3c80000000000000; bits < 0x3ff0000000000000;
       bits += 0x0000012345678abd) {
    for (const double x : {Double(bits), -Double(bits)}) {
      const int64_t units = std::bit_cast<int64_t>(WindowsAcos(x)) -
                            std::bit_cast<int64_t>(std::acos(x));
      ASSERT_LE(std::llabs(units), 1) << x;
    }
  }
}

}  // namespace
}  // namespace xrio
