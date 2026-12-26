// SPDX-License-Identifier: MIT
// Copyright (c) 2017-2025, Arm Limited.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to
// deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
// sell copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
// FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
// IN THE SOFTWARE.

// A port of the float log2 of Arm's optimized-routines (math/log2f.c and
// math/log2f_data.c), as Chrome on Windows x64 computes it. The polynomial
// is evaluated in double and rounded to float once, so a fused multiply-add
// would change no result: none is used, and none may be fused. The results
// for zero, negative values and NaNs are written out as the x64 arithmetic
// of the original gives them, so that every processor returns the same
// bits.

#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cstdint>
#include <limits>

#pragma clang fp contract(off)

namespace xrio {
namespace {

// log2(x) = k + log2(c) + log1p(z / c - 1) / ln(2), with x = 2^k z, z in
// [0x1.66p-1, 0x1.66p0] split into 16 intervals and c near the middle of
// z's: 1/c, then log2(c).
struct Entry {
  double inverse;
  double log2;
};
constexpr std::array<Entry, 16> kTable = {{
    {0x1.661ec79f8f3bep+0, -0x1.efec65b963019p-2},
    {0x1.571ed4aaf883dp+0, -0x1.b0b6832d4fca4p-2},
    {0x1.49539f0f010bp+0, -0x1.7418b0a1fb77bp-2},
    {0x1.3c995b0b80385p+0, -0x1.39de91a6dcf7bp-2},
    {0x1.30d190c8864a5p+0, -0x1.01d9bf3f2b631p-2},
    {0x1.25e227b0b8eap+0, -0x1.97c1d1b3b7afp-3},
    {0x1.1bb4a4a1a343fp+0, -0x1.2f9e393af3c9fp-3},
    {0x1.12358f08ae5bap+0, -0x1.960cbbf788d5cp-4},
    {0x1.0953f419900a7p+0, -0x1.a6f9db6475fcep-5},
    {0x1p+0, 0x0p+0},
    {0x1.e608cfd9a47acp-1, 0x1.338ca9f24f53dp-4},
    {0x1.ca4b31f026aap-1, 0x1.476a9543891bap-3},
    {0x1.b2036576afce6p-1, 0x1.e840b4ac4e4d2p-3},
    {0x1.9c2d163a1aa2dp-1, 0x1.40645f0c6651cp-2},
    {0x1.886e6037841edp-1, 0x1.88e9c2c1b9ff8p-2},
    {0x1.767dcf5534862p-1, 0x1.ce0a44eb17bccp-2},
}};

// log1p(r) / ln(2) is about kPoly[3] r + kPoly[2] r^2 + kPoly[1] r^3 +
// kPoly[0] r^4.
constexpr std::array<double, 4> kPoly = {
    -0x1.712b6f70a7e4dp-2,
    0x1.ecabf496832ep-2,
    -0x1.715479ffae3dep-1,
    0x1.715475f35c8b8p0,
};

constexpr uint32_t kOffset = 0x3f330000;
constexpr int kTableBits = 4;

}  // namespace

float WindowsLog2f(float x) {
  uint32_t ix = std::bit_cast<uint32_t>(x);
  // The original returns +0 here for every rounding mode, as it does in the
  // default one.
  if (ix == 0x3f800000) {
    return 0.0f;
  }
  if (ix - 0x00800000 >= 0x7f800000 - 0x00800000) {
    // Zero, subnormal, negative, infinite or NaN.
    if (ix * 2 == 0) {
      return -std::numeric_limits<float>::infinity();
    }
    if (ix == 0x7f800000) {
      return x;
    }
    if (ix * 2 > 0xff000000) {
      // (x - x) / (x - x) quiets a NaN, keeping its sign and payload.
      return std::bit_cast<float>(ix | 0x00400000);
    }
    if (ix & 0x80000000) {
      // (x - x) / (x - x) of a negative value or -inf gives x64's default
      // NaN, which has the sign bit set.
      return std::bit_cast<float>(0xffc00000u);
    }
    // A subnormal is scaled into the normal range, exactly.
    ix = std::bit_cast<uint32_t>(x * 0x1p23f);
    ix -= 23 << 23;
  }

  const uint32_t tmp = ix - kOffset;
  const uint32_t i = (tmp >> (23 - kTableBits)) % (1 << kTableBits);
  const uint32_t top = tmp & 0xff800000;
  const uint32_t iz = ix - top;
  // An arithmetic shift, as in the original.
  const int k = static_cast<int32_t>(tmp) >> 23;
  const double invc = kTable[i].inverse;
  const double logc = kTable[i].log2;
  const double z = std::bit_cast<float>(iz);

  const double r = z * invc - 1;
  const double y0 = logc + static_cast<double>(k);

  // The original's pipelined evaluation, in its order.
  const double r2 = r * r;
  double y = kPoly[1] * r + kPoly[2];
  y = kPoly[0] * r2 + y;
  const double p = kPoly[3] * r + y0;
  y = y * r2 + p;
  return static_cast<float>(y);
}

}  // namespace xrio
