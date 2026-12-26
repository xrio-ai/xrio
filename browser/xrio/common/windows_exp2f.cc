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

// A port of the float exp2 of Arm's optimized-routines (math/exp2f.c and
// math/exp2f_data.c), as Chrome on Windows x64 computes it: the table of 32
// entries and the cubic polynomial, evaluated in double and rounded to float
// once. Whether the three multiply-adds of the polynomial are fused or not
// gives the same float for every argument, so they are left unfused, one
// operation per statement.

#include <array>
#include <bit>
#include <cstdint>

#include "xrio/common/windows_math.h"

#pragma clang fp contract(off)

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}
uint32_t Top12(float value) {
  return std::bit_cast<uint32_t>(value) >> 20;
}

constexpr uint32_t kQuietBit = 0x00400000;
constexpr int kTableBits = 5;
constexpr uint64_t kTableSize = 1 << kTableBits;

// tab[i] = uint(2^(i / 32)) - (i << 47), so that adding k << 47 to tab[k % 32]
// gives the bits of 2^(k / 32) for an integer |k| < 150 * 32.
constexpr std::array<uint64_t, kTableSize> kTable = {
    0x3ff0000000000000, 0x3fefd9b0d3158574, 0x3fefb5586cf9890f,
    0x3fef9301d0125b51, 0x3fef72b83c7d517b, 0x3fef54873168b9aa,
    0x3fef387a6e756238, 0x3fef1e9df51fdee1, 0x3fef06fe0a31b715,
    0x3feef1a7373aa9cb, 0x3feedea64c123422, 0x3feece086061892d,
    0x3feebfdad5362a27, 0x3feeb42b569d4f82, 0x3feeab07dd485429,
    0x3feea47eb03a5585, 0x3feea09e667f3bcd, 0x3fee9f75e8ec5f74,
    0x3feea11473eb0187, 0x3feea589994cce13, 0x3feeace5422aa0db,
    0x3feeb737b0cdc5e5, 0x3feec49182a3f090, 0x3feed503b23e255d,
    0x3feee89f995ad3ad, 0x3feeff76f2fb5e47, 0x3fef199bdd85529c,
    0x3fef3720dcef9069, 0x3fef5818dcfba487, 0x3fef7c97337b9b5f,
    0x3fefa4afa2a490da, 0x3fefd0765b6e4540,
};

// 2^r ~= C0 r^3 + C1 r^2 + C2 r + 1 for r in [-1/64, 1/64].
constexpr double kC0 = 0x1.c6af84b912394p-5;
constexpr double kC1 = 0x1.ebfce50fac4f3p-3;
constexpr double kC2 = 0x1.62e42ff0c52d6p-1;
// 0x1.8p52 / 32: adding it rounds x to a multiple of 1/32 and leaves that
// multiple's integer in the low bits.
constexpr double kShift = 0x1.8p+52 / kTableSize;

}  // namespace

float WindowsExp2f(float x) {
  const double xd = x;
  const uint32_t abstop = Top12(x) & 0x7ff;
  if (abstop >= Top12(128.0f)) [[unlikely]] {
    // |x| >= 128 or x is a NaN.
    if (std::bit_cast<uint32_t>(x) == 0xff800000u) {
      return 0.0f;
    }
    if (abstop >= Top12(std::bit_cast<float>(0x7f800000u))) {
      // The original returns x + x: +infinity as it is, and a NaN quiet with
      // its sign and payload, written out here so that every processor gives
      // the same bits.
      const uint32_t bits = std::bit_cast<uint32_t>(x);
      if ((bits & 0x7fffffff) == 0x7f800000) {
        return x;
      }
      return std::bit_cast<float>(bits | kQuietBit);
    }
    if (x > 0.0f) {
      return std::bit_cast<float>(0x7f800000u);
    }
    if (x <= -150.0f) {
      return 0.0f;
    }
  }

  // x = k / 32 + r with r in [-1/64, 1/64] and an integer k.
  double kd = xd + kShift;
  const uint64_t ki = std::bit_cast<uint64_t>(kd);
  kd -= kShift;
  const double r = xd - kd;

  // 2^x = 2^(k / 32) * 2^r ~= s * (C0 r^3 + C1 r^2 + C2 r + 1).
  uint64_t t = kTable[ki % kTableSize];
  t += ki << (52 - kTableBits);
  const double s = Double(t);
  const double c0r = kC0 * r;
  const double z = c0r + kC1;
  const double r2 = r * r;
  const double c2r = kC2 * r;
  double y = c2r + 1.0;
  const double zr2 = z * r2;
  y = zr2 + y;
  y = y * s;
  return static_cast<float>(y);
}

}  // namespace xrio
