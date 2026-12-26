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

// Inputs near one whose exact logarithm lies just past a tie: Windows rounds
// them away from the correctly rounded result, 0.5035 and 0.5031 of a unit in
// the last place from the exact value.
TEST(WindowsMathLog2Test, RoundsAsWindowsNearATie) {
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3ff00a7877b0e723))), 0x3f6e2c536a8345fcu);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fefe9e6a2f8a249))), 0xbf6fece0fa816d04u);
}

// Windows takes the near-one series while the high word of x lies from
// 0x3fee0faa to 0x3ff1082b: outside it the table path's result, inside it the
// series', at e^(-1/16) and e^(1/16) and on the slivers past them.
TEST(WindowsMathLog2Test, TakesTheNearOneSeriesWhereWindowsDoes) {
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fee0f832ac40103))), 0xbfb7173cde4ba5d7u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fee0f8a66f864e1))), 0xbfb716e3f9d08f0au);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fee0fa9fbc70273))), 0xbfb7155ff7915d30u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fee0faafbc70100))), 0xbfb71553ae5e4ec0u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fee0fabfbc701d3))), 0xbfb71547652b8d03u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3fee0fb04d3f7f67))), 0xbfb715125773fd3fu);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3ff1082517e70065))), 0x3fb714bfe6b2ba5eu);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3ff1082b577d34ed))), 0x3fb71547652b82f3u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3ff1082bd77d3517))), 0x3fb715523ccbd997u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x3ff1082c577d34f6))), 0x3fb7155d146bd864u);
}

// Inputs away from one where Windows' table path and the code this file
// started from round differently, with Windows' results: tiny and huge
// values, and values in [0.5, 2] and [2, 1000].
TEST(WindowsMathLog2Test, MatchesWindowsAwayFromOne) {
  struct Row {
    uint64_t input;
    uint64_t result;
  };
  constexpr Row kRows[] = {
      {0x01a266cbe2fd7216u, 0xc08f2662ce216673u},
      {0x01a0d3dbacfdfb17u, 0xc08f276aff6b0b9cu},
      {0x0191a802e906e019u, 0xc08f2edcf512a068u},
      {0x3fe15acbff9debfcu, 0xbfec3f77c1ea355eu},
      {0x3ff65b63a3b213efu, 0x3fdee3cd9f64176du},
      {0x3ff41114f488aa03u, 0x3fd4e932fbf8d77du},
      {0x3ff2a8f50c781e73u, 0x3fcc6670d174094bu},
      {0x40584dbff019533fu, 0x401a6994443e81a7u},
      {0x408563d50e97a0dau, 0x4022d67526801a1eu},
      {0x4196e448b905fc36u, 0x403a844a0c51a1beu},
      {0x41e46a1f86b36ef4u, 0x403f59fd91a8bee3u},
      {0x5ab94b59e4536e43u, 0x407aca9266f37047u},
      {0x4053e85cbd2066e7u, 0x401942d1735f1082u},
      {0x3f80d2c8cd233c93u, 0xc01bb5ddfc33dfdcu},
      {0x40b3da7514521671u, 0x40289f641686b133u},
      {0x40380d9e4819fe8au, 0x40125a45c173f765u},
      {0x3ff899fe529dee18u, 0x3fe3dc950cc6f8e9u},
      {0x3fedd26ca6f2a1e8u, 0xbfba08c52b13d824u},
      {0x3fee01362b369c37u, 0xbfb7c71a6722cf29u},
      {0x3ff10399f5df7d3bu, 0x3fb6b22c8df60b61u},
      {0x3ff1178c21e123a8u, 0x3fb86228dfffa9aeu},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(Bits(WindowsLog2(Double(row.input))), row.result)
        << std::hex << row.input;
  }
}

// Inputs and Windows' own results: zeros, infinities, a NaN, subnormals,
// extremes, negative inputs, and values within 2^-8 of one.
TEST(WindowsMathLog2Test, MatchesWindowsResults) {
  struct Row {
    uint64_t input;
    uint64_t result;
  };
  constexpr Row kRows[] = {
    {0x0000000000000000u, 0xfff0000000000000u},
    {0x8000000000000000u, 0xfff0000000000000u},
    {0x7ff0000000000000u, 0x7ff0000000000000u},
    {0xfff0000000000000u, 0xfff8000000000000u},
    {0x7ff8000000000000u, 0x7ff8000000000000u},
    {0x0000000000000001u, 0xc090c80000000000u},
    {0x8000000000000001u, 0xfff8000000000000u},
    {0x0010000000000000u, 0xc08ff00000000000u},
    {0x000fffffffffffffu, 0xc08ff00000000000u},
    {0x7fefffffffffffffu, 0x4090000000000000u},
    {0xffefffffffffffffu, 0xfff8000000000000u},
    {0x3ff0000000000000u, 0x0000000000000000u},
    {0xbff0000000000000u, 0xfff8000000000000u},
    {0x3fe0000000000000u, 0xbff0000000000000u},
    {0xbfe0000000000000u, 0xfff8000000000000u},
    {0x4000000000000000u, 0x3ff0000000000000u},
    {0xc000000000000000u, 0xfff8000000000000u},
    {0x4008000000000000u, 0x3ff95c01a39fbd68u},
    {0xc008000000000000u, 0xfff8000000000000u},
    {0x3fb999999999999au, 0xc00a934f0979a371u},
    {0x4024000000000000u, 0x400a934f0979a371u},
    {0x400921fb54442d18u, 0x3ffa6c873498ddf7u},
    {0xc00921fb54442d18u, 0xfff8000000000000u},
    {0x3ff921fb54442d18u, 0x3fe4d90e6931bbeeu},
    {0x4005bf0a8b145769u, 0x3ff71547652b82feu},
    {0x3fefffffffffffffu, 0xbca71547652b82feu},
    {0x3ff0000000000001u, 0x3cb71547652b82fdu},
    {0x40862e42fefa39efu, 0x4022f14588b1f44au},
    {0xc0874910d52d3051u, 0xfff8000000000000u},
    {0x4480f0cf064dd592u, 0x405245465683a05eu},
    {0x4340000000000000u, 0x404a800000000000u},
    {0xc340000000000000u, 0xfff8000000000000u},
    {0x43e0000000000000u, 0x404f800000000000u},
    {0x3fdfffffffffffffu, 0xbff0000000000001u},
    {0x3ee4f8b588e368f1u, 0xc0309c1165ec0627u},
    {0x40f86a0000000000u, 0x40309c1165ec0627u},
    {0x4010fef9db22d0e5u, 0x4000b26db93d99beu},
    {0x4019c5a1cac08312u, 0x40058079f25713abu},
    {0x4000666666666666u, 0x3ff091ea6073fc54u},
    {0xbff6666666666666u, 0xfff8000000000000u},
    {0x3feffae629d012ebu, 0xbf4d720b1f9a25e0u},
    {0x3fefe3c4a0d692eeu, 0xbf7466736bd20e3cu},
    {0x3fefe6e535465cc9u, 0xbf7223118653f588u},
    {0x3ff00b4795e5b567u, 0x3f70402e05a62589u},
    {0x3fefe2bb4ab434eeu, 0xbf752686564a871fu},
    {0x3fefffea9ce843f6u, 0xbeeedaedec077fa1u},
    {0x3ff00d7a6d927db1u, 0x3f7369be4162f3e3u},
    {0x3fefe8700744974fu, 0xbf71056ad5ab0a5au},
    {0x3feffb3d11cbea1du, 0xbf4b7c3991f17a3fu},
    {0x3fefe0dea19d0971u, 0xbf767fa2865847a1u},
    {0x3feffc487654217fu, 0xbf45745c88370400u},
    {0x3ff00a58ee533698u, 0x3f6dd18fa7699653u},
    {0x3fefe2ef779aaa04u, 0xbf7500c0f194aedau},
    {0x3ff00c7b3d31fc90u, 0x3f71fabf0d3143bdu},
    {0x3feff0774b15cdcau, 0xbf666e9f179d1657u},
    {0x3ff00f7eba65cb09u, 0x3f764ffb4e325b26u},
    {0x3fefef2057d58775u, 0xbf685e5fe67ad409u},
    {0x3ff00989b632e4cau, 0x3f6b7d19c43483d7u},
    {0x3fefeb3d69cbad82u, 0xbf6dfd0f42f191feu},
    {0x3fefe47a131c3ab4u, 0xbf73e31e380db1b1u},
    {0x3fefec440a819903u, 0xbf6c813aa2a6410au},
    {0x3feffd04eefa46c1u, 0xbf41344a514205b6u},
    {0x3ff00ac2608a4971u, 0x3f6f010854747b9du},
    {0x3ff0091ef3f9dd1au, 0x3f6a49c29e938e0eu},
  };
  for (const Row& row : kRows) {
    EXPECT_EQ(Bits(WindowsLog2(Double(row.input))), row.result)
        << std::hex << row.input;
  }
}

TEST(WindowsMathLog2Test, GivesPowersOfTwoExactly) {
  EXPECT_EQ(Bits(WindowsLog2(1.0)), Bits(0.0));
  for (int exponent = -1074; exponent <= 1023; ++exponent) {
    EXPECT_EQ(WindowsLog2(std::ldexp(1.0, exponent)), exponent) << exponent;
  }
}

// A NaN comes back quiet, keeping its sign and payload, as Windows' results
// show for each of these.
TEST(WindowsMathLog2Test, KeepsANaNsPayload) {
  EXPECT_EQ(Bits(WindowsLog2(Double(0x7ff8000000001234))), 0x7ff8000000001234u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0xfff8000000000001))), 0xfff8000000000001u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0x7ff0000000000001))), 0x7ff8000000000001u);
  EXPECT_EQ(Bits(WindowsLog2(Double(0xfff4000000000000))), 0xfffc000000000000u);
}

// Subnormals, values near one and the rest each take their own path. Each
// stays within one unit in the last place of the system's log2: both give one
// of the two values on either side of the exact result.
TEST(WindowsMathLog2Test, StaysWithinOneUnitOfTheSystemsLog2) {
  auto check = [](uint64_t bits) {
    const double value = Double(bits);
    const int64_t units = std::bit_cast<int64_t>(WindowsLog2(value)) -
                          std::bit_cast<int64_t>(std::log2(value));
    return std::llabs(units) <= 1;
  };
  for (uint64_t bits = 1; bits < 0x7ff0000000000000u;
       bits += 0x0000123456789abdu) {
    ASSERT_TRUE(check(bits)) << Double(bits);
  }
  // Densely across the near-one range and past both its ends.
  for (uint64_t bits = 0x3fee000000000000u; bits < 0x3ff1100000000000u;
       bits += 0x00000003456789abu) {
    ASSERT_TRUE(check(bits)) << Double(bits);
  }
}

}  // namespace
}  // namespace xrio
