// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

float CorrectlyRounded(float value) {
  return static_cast<float>(std::log2(static_cast<double>(value)));
}

struct Row {
  uint32_t input;
  uint32_t result;
};

// Inputs and the results Windows gives for them: random values between 1/2
// and 2, near 1, between 2 and 1000, above 1000, random bit patterns, then
// zeros, infinities, NaN, negative values and others.
constexpr std::array<Row, 200> kWindowsResults = {{
    {0x3f0ad660, 0xbf61fbbe},
    {0x3fabc127, 0x3ed93148},
    {0x3f8287e5, 0x3ce765fe},
    {0x3fb5ab9e, 0x3f015370},
    {0x3fca6ff5, 0x3f294d06},
    {0x3f102fef, 0xbf5404ef},
    {0x3fc6cbe7, 0x3f229918},
    {0x3f943061, 0x3e585d8c},
    {0x3f36f0f3, 0xbef832f4},
    {0x3fc0389b, 0x3f162ced},
    {0x3f18875b, 0xbf3f3f82},
    {0x3fad872f, 0x3ee0c7e8},
    {0x3fd6f02b, 0x3f3f6e5e},
    {0x3f91bf19, 0x3e3fd013},
    {0x3f4958f4, 0xbeb162bd},
    {0x3fcaff47, 0x3f2a5224},
    {0x3ff72df7, 0x3f730ce6},
    {0x3fabc5e9, 0x3ed945be},
    {0x3f9a5eb6, 0x3e8a5dfb},
    {0x3ff09e14, 0x3f691cef},
    {0x3f5803fc, 0xbe7ae385},
    {0x3f91c71c, 0x3e402147},
    {0x3f6db994, 0xbddad48a},
    {0x3fa4a90f, 0x3eba08f9},
    {0x3fc88509, 0x3f25c91c},
    {0x3f994065, 0x3e84fef8},
    {0x3fcf0121, 0x3f318a60},
    {0x3fa998ab, 0x3ecfda2c},
    {0x3f8855d2, 0x3dba65e5},
    {0x3f27280d, 0xbf1d6d06},
    {0x3f07200f, 0xbf6bfe26},
    {0x3fc376c7, 0x3f1c5ab2},
    {0x3f7fd731, 0xba6b921e},
    {0x3f7f34c2, 0xbb92d607},
    {0x3f804ec0, 0x3b62f3ad},
    {0x3f8058a2, 0x3b7f651e},
    {0x3f801435, 0x3a692617},
    {0x3f8021a6, 0x3ac213ff},
    {0x3f803728, 0x3b1f0375},
    {0x3f7f424f, 0xbb890826},
    {0x3f7f3361, 0xbb93d576},
    {0x3f7f1f18, 0xbba283bc},
    {0x3f7fc48d, 0xbaab9cae},
    {0x3f7fa34a, 0xbb05d92b},
    {0x3f7f95e4, 0xbb193521},
    {0x3f805eea, 0x3b88bbef},
    {0x3f804d5c, 0x3b5ef2eb},
    {0x3f7faec4, 0xbaea89ca},
    {0x3f807b66, 0x3bb1b123},
    {0x3f801276, 0x3a55020e},
    {0x3f8052cf, 0x3b6ea23a},
    {0x3f804c03, 0x3b5b11c9},
    {0x3f7fba62, 0xbac8fac1},
    {0x3f7fd0b7, 0xba887c41},
    {0x3f806250, 0x3b8d9f63},
    {0x3f7f25e4, 0xbb9d9855},
    {0x3f7fb43c, 0xbadabd67},
    {0x3f7f1305, 0xbbab414e},
    {0x3f806acb, 0x3b99d1b5},
    {0x3f7fc44a, 0xbaac5e2d},
    {0x3f7f7d14, 0xbb3d11bb},
    {0x3f7f6779, 0xbb5c4e92},
    {0x3f7fdc5e, 0xba4daf5f},
    {0x3f805fb8, 0x3b89e444},
    {0x43b4a29f, 0x4107f373},
    {0x43a63bef, 0x4106087d},
    {0x435e9a8e, 0x40f98bf4},
    {0x4224a88f, 0x40aba06c},
    {0x4325ee8d, 0x40ebfb78},
    {0x442be91f, 0x4116cee9},
    {0x431ca585, 0x40e952e6},
    {0x43c718bd, 0x410a327c},
    {0x4301df48, 0x40e0ab9d},
    {0x441fc59c, 0x41151e30},
    {0x4224725a, 0x40ab9136},
    {0x438782a7, 0x410150ef},
    {0x40ab4eb3, 0x401ae88d},
    {0x43ce49c6, 0x410b042b},
    {0x438e0eca, 0x410267c5},
    {0x44651144, 0x411d6f1e},
    {0x442e8a17, 0x41172896},
    {0x44502de9, 0x411b3a18},
    {0x41bff117, 0x4092b46d},
    {0x408e9150, 0x4009f3c1},
    {0x43956c4e, 0x41039278},
    {0x4010266f, 0x3f95f15d},
    {0x43a67eb8, 0x410611c2},
    {0x41513d97, 0x406d6091},
    {0x438de627, 0x41026129},
    {0x436560f5, 0x40faee4a},
    {0x43c636c7, 0x410a183a},
    {0x443e07d0, 0x41191f14},
    {0x44109de8, 0x4112d145},
    {0x4229a2a1, 0x40ad0059},
    {0x440a0de9, 0x4111bed8},
    {0x4432f456, 0x4117bc35},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x44ccc2c5, 0x412ad840},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x79c19661, 0x42e93195},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000},
    {0xf4bea973, 0xffc00000},
    {0x27d58471, 0xc23d0c13},
    {0xb73bfe6a, 0xffc00000},
    {0xae9cf85c, 0xffc00000},
    {0xecf72440, 0xffc00000},
    {0x37ba4550, 0xc1775703},
    {0xc627ba78, 0xffc00000},
    {0x9e3629bb, 0xffc00000},
    {0x51f88e0e, 0x4213d466},
    {0x2bddc3e8, 0xc21cd415},
    {0xdc11fba4, 0xffc00000},
    {0xdd175789, 0xffc00000},
    {0xd06b970f, 0xffc00000},
    {0x53055bde, 0x421c3c97},
    {0x97128c52, 0xffc00000},
    {0x48aa9ad0, 0x419350ed},
    {0xf5864e7a, 0xffc00000},
    {0xc764dd22, 0xffc00000},
    {0x57a53ae3, 0x4241792c},
    {0x40da352a, 0x40314070},
    {0xbcfa33c4, 0xffc00000},
    {0xee51044c, 0xffc00000},
    {0xc3e1a1a1, 0xffc00000},
    {0x342dbb0a, 0xc1b4796e},
    {0x777f4916, 0x42dffdef},
    {0xde9163f0, 0xffc00000},
    {0x415eabe6, 0x40731f19},
    {0x6deb72dc, 0x42b9c230},
    {0x357e3530, 0xc1a014c2},
    {0x78698399, 0x42e3bc17},
    {0xc19a4b01, 0xffc00000},
    {0x68e0cd5d, 0x42a5a002},
    {0x00000000, 0xff800000},
    {0x80000000, 0xff800000},
    {0x7f800000, 0x7f800000},
    {0xff800000, 0xffc00000},
    {0x7fc00000, 0x7fc00000},
    {0x00000000, 0xff800000},
    {0x80000000, 0xff800000},
    {0x00000000, 0xff800000},
    {0x00000000, 0xff800000},
    {0x7f800000, 0x7f800000},
    {0xff800000, 0xffc00000},
    {0x3f800000, 0x00000000},
    {0xbf800000, 0xffc00000},
    {0x3f000000, 0xbf800000},
    {0xbf000000, 0xffc00000},
    {0x40000000, 0x3f800000},
    {0xc0000000, 0xffc00000},
    {0x40400000, 0x3fcae00d},
    {0xc0400000, 0xffc00000},
    {0x3dcccccd, 0xc0549a78},
    {0x41200000, 0x40549a78},
    {0x40490fdb, 0x3fd3643a},
    {0xc0490fdb, 0xffc00000},
    {0x3fc90fdb, 0x3f26c874},
    {0x402df854, 0x3fb8aa3b},
    {0x3f800000, 0x00000000},
    {0x3f800000, 0x00000000},
    {0x44317218, 0x41178a2c},
    {0xc43a4887, 0xffc00000},
    {0x64078678, 0x42922a33},
    {0x5a000000, 0x42540000},
    {0xda000000, 0xffc00000},
    {0x5f000000, 0x427c0000},
    {0x3f000000, 0xbf800000},
    {0x3727c5ac, 0xc184e08b},
    {0x47c35000, 0x4184e08b},
    {0x4087f7cf, 0x4005936e},
    {0x40ce2d0e, 0x402c03cf},
    {0x40033333, 0x3f848f53},
    {0xbfb33333, 0xffc00000},
}};

TEST(WindowsMathLog2fTest, GivesWindowsResults) {
  for (const Row& row : kWindowsResults) {
    EXPECT_EQ(Bits(WindowsLog2f(Float(row.input))), row.result)
        << std::hex << row.input;
  }
}

// Values whose exact logarithm lies within 1e-7 of a unit in the last place
// from a tie: Windows rounds them one way and a correctly rounded log2f the
// other.
TEST(WindowsMathLog2fTest, RoundsAsWindowsNearATie) {
  EXPECT_EQ(Bits(WindowsLog2f(Float(0x3feddffdu))), 0x3f64e117u);
  EXPECT_EQ(Bits(CorrectlyRounded(Float(0x3feddffdu))), 0x3f64e116u);

  EXPECT_EQ(Bits(WindowsLog2f(Float(0x445b1bd1u))), 0x411c6875u);
  EXPECT_EQ(Bits(CorrectlyRounded(Float(0x445b1bd1u))), 0x411c6876u);
}

TEST(WindowsMathLog2fTest, GivesPowersOfTwoExactly) {
  EXPECT_EQ(Bits(WindowsLog2f(1.0f)), Bits(0.0f));
  // From the smallest subnormal to the largest power of two.
  for (int exponent = -149; exponent <= 127; ++exponent) {
    EXPECT_EQ(WindowsLog2f(std::ldexp(1.0f, exponent)),
              static_cast<float>(exponent))
        << exponent;
  }
}

TEST(WindowsMathLog2fTest, HandlesValuesWithoutAFiniteLogarithm) {
  constexpr float kInfinity = std::numeric_limits<float>::infinity();

  EXPECT_EQ(WindowsLog2f(0.0f), -kInfinity);
  EXPECT_EQ(WindowsLog2f(-0.0f), -kInfinity);
  EXPECT_EQ(WindowsLog2f(kInfinity), kInfinity);
  // Windows' NaN for a negative value has the sign bit set.
  EXPECT_EQ(Bits(WindowsLog2f(-1.0f)), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsLog2f(-kInfinity)), 0xffc00000u);
  EXPECT_EQ(Bits(WindowsLog2f(Float(0x80000001u))), 0xffc00000u);
}

// A NaN comes back quiet, with its sign and payload.
TEST(WindowsMathLog2fTest, KeepsANaNsPayload) {
  EXPECT_EQ(Bits(WindowsLog2f(Float(0x7fc00000u))), 0x7fc00000u);
  EXPECT_EQ(Bits(WindowsLog2f(Float(0xffc12345u))), 0xffc12345u);
  EXPECT_EQ(Bits(WindowsLog2f(Float(0x7f800001u))), 0x7fc00001u);
  EXPECT_EQ(Bits(WindowsLog2f(Float(0xffa00000u))), 0xffe00000u);
}

// Subnormals and the rest each take their own path, and each stays within
// one unit in the last place of the correctly rounded result.
TEST(WindowsMathLog2fTest, StaysWithinOneUnitOfTheCorrectlyRoundedResult) {
  int differences = 0;
  for (uint32_t bits = 1; bits < 0x7f800000u; bits += 7919) {
    const float value = Float(bits);
    const int32_t units = std::bit_cast<int32_t>(WindowsLog2f(value)) -
                          std::bit_cast<int32_t>(CorrectlyRounded(value));
    ASSERT_LE(std::abs(units), 1) << value;
    differences += units != 0;
  }
  // It rounds some values the other way.
  EXPECT_GT(differences, 0);
}

}  // namespace
}  // namespace xrio
