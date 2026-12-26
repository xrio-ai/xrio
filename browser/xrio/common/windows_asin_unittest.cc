// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <initializer_list>
#include <ios>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t AsinBits(uint64_t x) {
  return Bits(WindowsAsin(Double(x)));
}

struct Row {
  uint64_t x;
  uint64_t asin;
};

TEST(WindowsMathAsinTest, KeepsANaNsSignAndPayloadAndQuietsIt) {
  EXPECT_EQ(AsinBits(0x7ff8000000000000), 0x7ff8000000000000u);
  EXPECT_EQ(AsinBits(0x7ff0000000000001), 0x7ff8000000000001u);
  EXPECT_EQ(AsinBits(0xfff4000000000123), 0xfffc000000000123u);
  EXPECT_EQ(AsinBits(0xffffffffffffffff), 0xffffffffffffffffu);
  EXPECT_EQ(AsinBits(0x7ff19a20d5ab267f), 0x7ff99a20d5ab267fu);
  EXPECT_EQ(AsinBits(0xfff5fa2236853d72), 0xfffdfa2236853d72u);
  EXPECT_EQ(AsinBits(0xfffed7cf8fe3ad61), 0xfffed7cf8fe3ad61u);
}

// Outside [-1, 1], infinities included, the result is the processor's
// default NaN, whose sign bit is set.
TEST(WindowsMathAsinTest, GivesTheDefaultNaNOutsideItsDomain) {
  constexpr uint64_t kArguments[] = {
      0x3ff0000000000001, 0xbff0000000000001, 0x4000000000000000,
      0x7fefffffffffffff, 0x7ff0000000000000, 0xfff0000000000000,
  };
  for (const uint64_t x : kArguments) {
    EXPECT_EQ(AsinBits(x), 0xfff8000000000000u) << std::hex << x;
  }
}

TEST(WindowsMathAsinTest, GivesHalfPiAtOne) {
  EXPECT_EQ(AsinBits(0x3ff0000000000000), 0x3ff921fb54442d18u);
  EXPECT_EQ(AsinBits(0xbff0000000000000), 0xbff921fb54442d18u);
}

// Below 2^-28 the result is the argument itself, zeros keeping their sign.
TEST(WindowsMathAsinTest, GivesTinyArgumentsBack) {
  constexpr uint64_t kArguments[] = {
      0x0000000000000000, 0x8000000000000000, 0x0000000000000001,
      0x800fffffffffffff, 0x0010000000000000, 0x3e2fffffffffffff,
      0xbe2fffffffffffff,
  };
  for (const uint64_t x : kArguments) {
    EXPECT_EQ(AsinBits(x), x) << std::hex << x;
  }
}

// Each side of the cuts at 2^-28, 1/2 and 1.
TEST(WindowsMathAsinTest, GivesEachSideOfItsCuts) {
  constexpr Row kRows[] = {
      {0x3e30000000000000, 0x3e30000000000000},
      {0x3e30000000000001, 0x3e30000000000001},
      {0xbe30000000000001, 0xbe30000000000001},
      {0x3fdffffffffffffe, 0x3fe0c152382d7364},
      {0x3fdfffffffffffff, 0x3fe0c152382d7365},
      {0x3fe0000000000000, 0x3fe0c152382d7366},
      {0x3fe0000000000001, 0x3fe0c152382d7366},
      {0xbfe0000000000001, 0xbfe0c152382d7366},
      {0x3feffffffffffffe, 0x3ff921fb4e9c057e},
      {0x3fefffffffffffff, 0x3ff921fb50442d18},
      {0xbfefffffffffffff, 0xbff921fb50442d18},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(AsinBits(row.x), row.asin) << std::hex << row.x;
  }
}

// Arguments on which a build that rounds each multiply-add twice, product
// then sum, gives another result.
TEST(WindowsMathAsinTest, FusesEachMultiplyAddAsWindowsDoes) {
  constexpr Row kRows[] = {
      // Within one expression of the C code, below and above 1/2.
      {0x3fdfc233f28ac9f4, 0x3fe09dafef0f7564},
      {0x3fd47cac0697bf6c, 0x3fd4daa4b51ade59},
      {0xbfd94e34a9fa29cc, 0xbfda041ea3fc3496},
      {0x3fe3cdf07484755e, 0x3fe55abf5eee6076},
      {0xbfe1c3f5ba1d44f2, 0xbfe2d58d6862c2fb},
      {0xbfeaeaba3e116b58, 0xbfeffb2f55e272c8},
      // y * u + y, which the C code writes as two statements.
      {0xbfd392093a3ab1f8, 0xbfd3e39864399087},
      {0x3fd51290b6e682cc, 0x3fd5791f9fb9333b},
      {0x3fcb8e8abc9ce4f0, 0x3fcbc634ac174a47},
      {0xbfc88a8dc5b33e08, 0xbfc8b1b21639913d},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(AsinBits(row.x), row.asin) << std::hex << row.x;
  }
}

// A sample of Windows' own results over [-1, 1].
TEST(WindowsMathAsinTest, MatchesASampleOfWindowsResults) {
  constexpr Row kRows[] = {
      {0x3fee44ec026c84e2, 0x3ff3d8abfae78b69},
      {0xbfd31a5bc4fdbc34, 0xbfd3660cc91171f6},
      {0x3feb6a80a1c2e16c, 0x3ff07685b3d87642},
      {0xbfad413bad4812e0, 0xbfad455071ce6643},
      {0x3fec4baf30b9921a, 0x3ff15b97e4eb5064},
      {0x3fe61344f2a65744, 0x3fe85c7222c2bc86},
      {0xbfd704ab9031c46c, 0xbfd78bbb41c38143},
      {0xbfe25d9cb8c5d9dc, 0xbfe38fb793b8c7ae},
      {0x3fe646c477c2c16a, 0x3fe8a3e0dfb90099},
      {0x3faf0fb08aa48b6c, 0x3faf149348556969},
      {0xbea635cc0d53f7b4, 0xbea635cc0d53f97d},
      {0x3ee3b316e40bc299, 0x3ee3b316e40d0122},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(AsinBits(row.x), row.asin) << std::hex << row.x;
  }
}

// Every path stays within one unit in the last place of the system's asin.
TEST(WindowsMathAsinTest, StaysWithinOneUnitOfTheSystemsAsin) {
  for (uint64_t bits = 0x3e30000000000000; bits < 0x3ff0000000000000;
       bits += 0x0000001234567891) {
    for (const double x : {Double(bits), -Double(bits)}) {
      const int64_t units = std::bit_cast<int64_t>(WindowsAsin(x)) -
                            std::bit_cast<int64_t>(std::asin(x));
      ASSERT_LE(std::llabs(units), 1) << x;
    }
  }
}

}  // namespace
}  // namespace xrio
