// SPDX-License-Identifier: MIT
// Copyright (c) 2002-2019 Advanced Micro Devices, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this Software and associated documentaon files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

// hypotf as Chrome on Windows x64 computes it: a port of AMD's Windows libm
// hypotf.c (amd/win-libm), step for step. It squares and adds in double and
// takes one double square root, so the float result is rounded twice and
// differs from a correctly rounded hypotf where the exact value lies very
// near a tie between two floats.
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_math.h"

// Each operation rounds on its own, as in the original: nothing is fused.
// Chromium builds with -ffp-contract=off, and this keeps it so under any
// setting that honors the pragma.
#pragma clang fp contract(off)

namespace xrio {
namespace {

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kMantissaBits = 0x000fffffffffffff;
constexpr uint64_t kExponentShift = 52;
// The biased exponent of infinities and NaNs.
constexpr uint64_t kInfOrNanExponent = 2047;
constexpr uint32_t kFloatQuietBit = 0x00400000;
constexpr uint32_t kFloatInfinity = 0x7f800000;

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

}  // namespace

float WindowsHypotf(float x, float y) {
  const double dx = x;
  const double dy = y;
  // The largest finite float, as a double.
  const double large = std::bit_cast<double>(uint64_t{0x47efffffe0000000});

  // The original reads the exponents from the doubles; widening a float
  // keeps an infinity infinite and a NaN a NaN.
  const uint64_t avx = std::bit_cast<uint64_t>(dx) & ~kSignBit;
  const uint64_t avy = std::bit_cast<uint64_t>(dy) & ~kSignBit;
  const uint64_t ux = avx >> kExponentShift;
  const uint64_t uy = avy >> kExponentShift;

  if (ux == kInfOrNanExponent || uy == kInfOrNanExponent) {
    // An infinity gives +infinity even beside a NaN, a signalling one
    // included, as Windows' own results show; C99 asks it for a quiet NaN.
    if ((ux == kInfOrNanExponent && (avx & kMantissaBits) == 0) ||
        (uy == kInfOrNanExponent && (avy & kMantissaBits) == 0)) {
      return Float(kFloatInfinity);
    }
    // The original returns x*x + y*y in float here. On x64 a NaN operand
    // comes out of each operation quiet, with its sign and payload, and the
    // addition gives its first operand's NaN when both are NaNs. The C code
    // leaves that order to the compiler; Windows gives x's NaN, as every
    // pair of two NaNs with different payloads in a table of its results
    // shows (12 of 12, among them x = 0xffd1503b, y = 0xffdbf00e). That is
    // stated here in bits because arm64 propagates NaNs by other rules.
    const uint32_t x_bits = std::bit_cast<uint32_t>(x);
    const uint32_t y_bits = std::bit_cast<uint32_t>(y);
    if (std::isnan(x)) {
      return Float(x_bits | kFloatQuietBit);
    }
    return Float(y_bits | kFloatQuietBit);
  }

  // Each operation on its own statement, as the original rounds each: the
  // squares of floats are exact in double, their sum and its root are not.
  const double xx = dx * dx;
  const double yy = dy * dy;
  const double dr = xx + yy;
  const double retval = std::sqrt(dr);

  // The original returns +infinity, through its error handler, for any root
  // above the largest float, also where rounding to float would give the
  // largest float.
  if (retval > large) {
    return Float(kFloatInfinity);
  }
  return static_cast<float>(retval);
}

}  // namespace xrio
