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

uint32_t Hypotf(uint32_t x, uint32_t y) {
  return Bits(WindowsHypotf(Float(x), Float(y)));
}

struct Case {
  uint32_t x;
  uint32_t y;
  uint32_t expected;
  uint32_t correctly_rounded;
};

// Pairs whose exact hypot lies so near a tie between two floats that the
// double sum and root, rounded to float, land on the other side of it.
constexpr Case kNearTies[] = {
    {0x4a4feed7, 0xcbb50358, 0x4bb6de9e, 0x4bb6de9f},
    {0xbed81fbf, 0xc20e13cf, 0x420e1660, 0x420e1661},
    {0xeab6ebbe, 0x6d6be292, 0x6d6bf44c, 0x6d6bf44d},
    {0xe08c4d29, 0x5abd84ab, 0x608c4d2a, 0x608c4d29},
    {0x5b151735, 0xdd879cf0, 0x5d87b16c, 0x5d87b16b},
    {0x7c6e37e1, 0x7f6484ed, 0x7f648cb0, 0x7f648caf},
};

TEST(WindowsMathHypotfTest, RoundsTwiceNearATie) {
  for (const Case& c : kNearTies) {
    EXPECT_EQ(Hypotf(c.x, c.y), c.expected) << std::hex << c.x << " " << c.y;
    EXPECT_NE(c.expected, c.correctly_rounded);
  }
}

// A root just above the largest float gives infinity, though it would round
// to the largest float.
TEST(WindowsMathHypotfTest, OverflowsJustAboveTheLargestFloat) {
  EXPECT_EQ(Hypotf(0x7f4e0825, 0x7f17f196), 0x7f800000u);
  EXPECT_EQ(Hypotf(0x7f7fffff, 0x76800000), 0x7f800000u);
  EXPECT_EQ(Hypotf(0x7f7fffff, 0x00000000), 0x7f7fffffu);
  EXPECT_EQ(Hypotf(0xff7fffff, 0x80000001), 0x7f7fffffu);
}

TEST(WindowsMathHypotfTest, GivesExactResultsExactly) {
  EXPECT_EQ(WindowsHypotf(3.0f, 4.0f), 5.0f);
  EXPECT_EQ(WindowsHypotf(-3.0f, 4.0f), 5.0f);
  EXPECT_EQ(WindowsHypotf(-0.0f, -3.0f), 3.0f);
  EXPECT_EQ(Bits(WindowsHypotf(0.0f, 0.0f)), 0u);
  EXPECT_EQ(Bits(WindowsHypotf(-0.0f, -0.0f)), 0u);
  // Subnormals: 3, 4 and 5 times the smallest.
  EXPECT_EQ(Hypotf(0x00000003, 0x80000004), 0x00000005u);
  EXPECT_EQ(Hypotf(0x00000001, 0x00000001), 0x00000001u);
  // A Pythagorean triple whose hypot is an exact tie: it goes to even.
  EXPECT_EQ(Hypotf(0xaf7fffdc, 0x2cbd8460), 0x2f8008b2u);
}

TEST(WindowsMathHypotfTest, HandlesInfinitiesAndNaNs) {
  constexpr uint32_t kInfinity = 0x7f800000;
  // An infinity wins over a NaN, quiet or signalling, in either place.
  EXPECT_EQ(Hypotf(0x7f800000, 0x7fc00000), kInfinity);
  EXPECT_EQ(Hypotf(0xff800000, 0x7f800001), kInfinity);
  EXPECT_EQ(Hypotf(0xffc12345, 0xff800000), kInfinity);
  EXPECT_EQ(Hypotf(0x3f800000, 0xff800000), kInfinity);
  // A NaN comes back quiet, with its sign and payload.
  EXPECT_EQ(Hypotf(0xff800001, 0x3f800000), 0xffc00001u);
  EXPECT_EQ(Hypotf(0x00000000, 0x7fa5a5a5), 0x7fe5a5a5u);
  EXPECT_EQ(Hypotf(0x7fc12345, 0x7f7fffff), 0x7fc12345u);
  // Of two NaNs, x's, as Windows gives it.
  EXPECT_EQ(Hypotf(0xffd1503b, 0xffdbf00e), 0xffd1503bu);
  EXPECT_EQ(Hypotf(0x7fc12345, 0xffd00001), 0x7fc12345u);
  EXPECT_EQ(Hypotf(0x7fa5a5a5, 0xffd00001), 0x7fe5a5a5u);
}

struct Row {
  uint32_t x;
  uint32_t y;
  uint32_t expected;
};

// Rows of a table of Windows' own hypotf results: zeros, infinities, a NaN
// and ordinary values beside each other, random inputs over two ranges and
// random bit patterns, with every pair of two different NaNs among them.
constexpr Row kWindowsResults[] = {
    {0x00000000, 0x00000000, 0x00000000}, {0x80000000, 0x402df854, 0x402df854},
    {0xff800000, 0x80000000, 0x7f800000}, {0x7fc00000, 0xc0400000, 0x7fc00000},
    {0x00000000, 0x47c35000, 0x47c35000}, {0x00000000, 0xbf800000, 0x3f800000},
    {0x00000000, 0x64078678, 0x64078678}, {0xff800000, 0x00000000, 0x7f800000},
    {0x3f800000, 0x402df854, 0x40395e66}, {0x3f000000, 0x80000000, 0x3f000000},
    {0xbf000000, 0xc0400000, 0x4042a5fe}, {0x40000000, 0x47c35000, 0x47c35000},
    {0x40400000, 0xbf800000, 0x404a62c2}, {0xc0400000, 0x64078678, 0x64078678},
    {0x41200000, 0x00000000, 0x41200000}, {0x40490fdb, 0x402df854, 0x4084f079},
    {0x3fc90fdb, 0x80000000, 0x3fc90fdb}, {0x402df854, 0xc0400000, 0x40818c00},
    {0x3f800000, 0x47c35000, 0x47c35000}, {0x44317218, 0xbf800000, 0x44317224},
    {0xc43a4887, 0x64078678, 0x64078678}, {0x5a000000, 0x00000000, 0x5a000000},
    {0xda000000, 0x402df854, 0x5a000000}, {0x3f000000, 0x80000000, 0x3f000000},
    {0x3727c5ac, 0xc0400000, 0x40400000}, {0x47c35000, 0x47c35000, 0x480a1b57},
    {0x40ce2d0e, 0xbf800000, 0x40d0a500}, {0x40033333, 0x64078678, 0x64078678},
    {0x43c6a7e0, 0xc429de3e, 0x4444c6ed}, {0x444c2598, 0xc23eb7e6, 0x444c7e9b},
    {0x431f0aca, 0x43b21ee9, 0x43c310cd}, {0xc41e08eb, 0x44797940, 0x4493a892},
    {0x43de3707, 0xc42ccb82, 0x444d6f01}, {0x4413b710, 0x440a07d3, 0x444a2b30},
    {0xc4780495, 0x441fbf11, 0x44938178}, {0xc47573a6, 0x444cdfe3, 0x449fdc03},
    {0x438e9afe, 0xc431db5f, 0x443f9e02}, {0x43f46e34, 0x44255f47, 0x444da1cb},
    {0x437a2554, 0x441b17fd, 0x44273a1c}, {0x445c83b5, 0xc4784d00, 0x44a60ac7},
    {0x43af474d, 0xc461d0fe, 0x447239fc}, {0xc421d3ed, 0xc3af7c02, 0x44381585},
    {0xc293d386, 0xc477418f, 0x4477f213}, {0xc3f3105d, 0xc475d4ba, 0x44891da0},
    {0xc4336fc4, 0x4411307e, 0x4466d1b0}, {0x44418b46, 0xc29304e2, 0x44426a21},
    {0xc47426f5, 0x4356b1e3, 0x4479fb78}, {0xc3468737, 0xc426e5fe, 0x442e1f31},
    {0x4447988c, 0x4469ef07, 0x4499c182}, {0xc3a384c5, 0x445a79b5, 0x446945c7},
    {0x436a277a, 0x4458eef2, 0x4460b15b}, {0x43c995cc, 0xc42c7f55, 0x4447c93f},
    {0xc43f2332, 0x4417161e, 0x4473a3f0}, {0xc46fa9a6, 0xc4691381, 0x44a72797},
    {0xc422e488, 0x441d1fac, 0x44625292}, {0x42e941f8, 0x442d0a61, 0x442f7ad6},
    {0x7f800000, 0x7f800000, 0x7f800000}, {0x41049028, 0x7f800000, 0x7f800000},
    {0x00000000, 0x7f800000, 0x7f800000}, {0x00000000, 0x7f800000, 0x7f800000},
    {0x00000000, 0x7f800000, 0x7f800000}, {0x7f800000, 0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000, 0x7f800000}, {0x7f800000, 0x00000000, 0x7f800000},
    {0x7f800000, 0x00000000, 0x7f800000}, {0x3d64de39, 0x00000000, 0x3d64de39},
    {0x7f800000, 0x00000000, 0x7f800000}, {0x7f800000, 0x7f800000, 0x7f800000},
    {0x7f800000, 0x00000000, 0x7f800000}, {0x7f800000, 0x00000000, 0x7f800000},
    {0x00000000, 0x7f800000, 0x7f800000}, {0x7f800000, 0x7f800000, 0x7f800000},
    {0x7f800000, 0x00000000, 0x7f800000}, {0x00000000, 0x00000000, 0x00000000},
    {0x00000000, 0x00000000, 0x00000000}, {0x7f800000, 0x309f6d47, 0x7f800000},
    {0x00000000, 0x00000000, 0x00000000}, {0x7f800000, 0x00000000, 0x7f800000},
    {0x7f800000, 0x2434b3b7, 0x7f800000}, {0x7f800000, 0x7f800000, 0x7f800000},
    {0x7f800000, 0x7f800000, 0x7f800000}, {0x7f800000, 0x00000000, 0x7f800000},
    {0x00000000, 0x7f800000, 0x7f800000}, {0x00000000, 0x7f800000, 0x7f800000},
    {0x4ee207f8, 0x4067c358, 0x4ee207f8}, {0xffd1503b, 0xffdbf00e, 0xffd1503b},
    {0x7fe0a2e2, 0xffec42a9, 0x7fe0a2e2}, {0xbb51c7c1, 0x843de606, 0x3b51c7c1},
    {0x7e8b6444, 0x8ac75e72, 0x7e8b6444}, {0x2fde7528, 0xa9505989, 0x2fde7528},
    {0xffdd0e0e, 0x7ffaefb2, 0xffdd0e0e}, {0x21a78252, 0x4daa4f30, 0x4daa4f30},
    {0x7eaea280, 0xb51975b2, 0x7eaea280}, {0xe572c406, 0xbd9cbbc8, 0x6572c406},
    {0x518b0c63, 0x94fdf15c, 0x518b0c63}, {0xf0c3ed95, 0x76dff2df, 0x76dff2df},
    {0x7fe67cee, 0x7fcd09e5, 0x7fe67cee}, {0xc30f188b, 0x35b5fe5f, 0x430f188b},
    {0x1e5df3bd, 0xa8e8ffcf, 0x28e8ffcf}, {0xfd8f405c, 0x0cd8e4f8, 0x7d8f405c},
    {0x5f71bfd1, 0xf5d499e1, 0x75d499e1}, {0xbd62c5a4, 0xddf29040, 0x5df29040},
    {0x7fff779c, 0xffddd618, 0x7fff779c}, {0x29e775dd, 0x78b839d9, 0x78b839d9},
    {0x7fd25f56, 0x7fd9eb04, 0x7fd25f56}, {0x279b4e86, 0xdd2f8f5b, 0x5d2f8f5b},
    {0xc878fb60, 0xe28deb6e, 0x628deb6e}, {0xffc504c1, 0x7ff87a55, 0xffc504c1},
    {0xbc7df210, 0xe3e42529, 0x63e42529}, {0xbbb39d30, 0xbd3213ef, 0x3d337cd5},
    {0xc0195222, 0x304552c7, 0x40195222}, {0x7fc64f25, 0x7fe6cbbd, 0x7fc64f25},
    {0xfffd8303, 0x7fc5381b, 0xfffd8303}, {0x25d8f53f, 0xb2ba51ab, 0x32ba51ab},
    {0x78526c23, 0x065b4e4b, 0x78526c23}, {0x77758740, 0x787a4b5e, 0x7880db08},
    {0x7fe8d158, 0x7fc3a2c9, 0x7fe8d158}, {0xfff8b044, 0x7fe79fc5, 0xfff8b044},
    {0x538db7dd, 0xa39e2fad, 0x538db7dd}, {0x38b12e4b, 0xe5ed2cf4, 0x65ed2cf4},
    {0x1e2c5399, 0x8cff95c5, 0x1e2c5399}, {0x7fef93f7, 0xffe1f0bd, 0x7fef93f7},
    {0x35302fb5, 0x82df3fba, 0x35302fb5}, {0x721a7f75, 0xfe0b377e, 0x7e0b377e},
};

TEST(WindowsMathHypotfTest, MatchesWindowsResults) {
  for (const Row& row : kWindowsResults) {
    EXPECT_EQ(Hypotf(row.x, row.y), row.expected)
        << std::hex << row.x << " " << row.y;
  }
}

// Across the float range, the result is within one unit in the last place
// of the double hypot rounded to float.
TEST(WindowsMathHypotfTest, StaysWithinOneUnitOfTheDoubleHypot) {
  for (uint32_t x = 0; x < 0x7f800000u; x += 104729) {
    for (uint32_t y = x & 0xfff; y < 0x7f800000u; y += 15485863) {
      const double dx = Float(x);
      const double dy = Float(y);
      const float expected = static_cast<float>(std::hypot(dx, dy));
      const int64_t units = int64_t{Hypotf(x, y)} - int64_t{Bits(expected)};
      ASSERT_LE(std::llabs(units), 1) << std::hex << x << " " << y;
    }
  }
}

}  // namespace
}  // namespace xrio
