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

// hypot as Chrome on Windows x64 computes it: a port of AMD's hypot.c
// (amd/win-libm), statement for statement. That file is built with
// FAST_BUT_GREATER_THAN_ONE_ULP defined, so it squares and adds in plain
// double arithmetic and is not correctly rounded: a page that reads the
// result exactly sees where it rounds otherwise.
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>

// Each operation rounds on its own, as in the original: nothing is fused.
// Chromium builds with -ffp-contract=off, and this keeps it so under any
// setting that honors the pragma.
#pragma clang fp contract(off)

namespace xrio {
namespace {

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kMantissaBits = 0x000fffffffffffff;
constexpr uint64_t kQuietBit = 0x0008000000000000;
constexpr uint64_t kInfinityBits = 0x7ff0000000000000;
constexpr uint64_t kInfiniteExponent = 0x7ff;
constexpr uint64_t kExponentBias = 1023;
constexpr int kMantissaLength = 53;

// 600 in the exponent field. Adding it to or subtracting it from the bits of
// a normal number scales the number by 2^600 or 2^-600 exactly.
constexpr uint64_t kSixHundred = 0x2580000000000000;
// 601 in the exponent field, which is also the bits of 2^-422. Adding it to
// the bits of a subnormal gives 2^-422 times (1 + its mantissa scaled up);
// subtracting 2^-422 then leaves the subnormal scaled by 2^600, exactly.
constexpr uint64_t kSixHundredOne = 0x2590000000000000;

// The largest finite double.
constexpr uint64_t kLargest = 0x7fefffffffffffff;

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

}  // namespace

double WindowsHypot(double x, double y) {
  const uint64_t x_bits = Bits(x);
  const uint64_t y_bits = Bits(y);
  uint64_t ux = x_bits & ~kSignBit;
  uint64_t uy = y_bits & ~kSignBit;
  const uint64_t xexp = ux >> 52;
  const uint64_t yexp = uy >> 52;

  if (xexp == kInfiniteExponent || yexp == kInfiniteExponent) {
    // An infinity gives +infinity even beside a NaN, a signalling one
    // included, as Windows' own results show; C99 asks it for a quiet NaN.
    if ((xexp == kInfiniteExponent && (ux & kMantissaBits) == 0) ||
        (yexp == kInfiniteExponent && (uy & kMantissaBits) == 0)) {
      return Double(kInfinityBits);
    }
    // The original returns x * x + y * y here. On x64 a multiply or an add
    // gives back its NaN operand quiet, with its sign and payload, and of two
    // NaNs the first; which product comes first is the compiler's choice, and
    // Windows gives x's NaN when both are NaNs. That is written out on the
    // bits so that every processor gives the same NaN.
    if (xexp == kInfiniteExponent) {
      return Double(x_bits | kQuietBit);
    }
    return Double(y_bits | kQuietBit);
  }

  x = Double(ux);
  y = Double(uy);

  const int dexp = static_cast<int>(xexp) - static_cast<int>(yexp);
  int expadjust = 0;

  if (ux == 0) {
    return y;
  }
  if (uy == 0) {
    return x;
  }
  if (dexp > kMantissaLength + 1 || dexp < -kMantissaLength - 1) {
    // The smaller one cannot change the larger's square, but the sum rounds
    // the larger as the original does.
    return x + y;
  }
  if (xexp > kExponentBias + 500 || yexp > kExponentBias + 500) {
    // The squares could overflow.
    expadjust = 600;
    ux -= kSixHundred;
    x = Double(ux);
    uy -= kSixHundred;
    y = Double(uy);
  } else if (xexp < kExponentBias - 500 || yexp < kExponentBias - 500) {
    // The squares could underflow.
    expadjust = -600;
    if (xexp == 0) {
      x = Double(ux + kSixHundredOne);
      x = x - Double(kSixHundredOne);
      ux = Bits(x);
    } else {
      ux += kSixHundred;
      x = Double(ux);
    }
    if (yexp == 0) {
      y = Double(uy + kSixHundredOne);
      y = y - Double(kSixHundredOne);
      uy = Bits(y);
    } else {
      uy += kSixHundred;
      y = Double(uy);
    }
  }

  // Each square and the sum round on their own: the original neither fuses
  // them nor carries the extra precision of its slower path.
  const double x_squared = x * x;
  const double y_squared = y * y;
  const double r = x_squared + y_squared;
  double result = std::sqrt(r);

  // Scaling back by 2^expadjust rounds again where the result is subnormal,
  // and overflows where the result is beyond the largest double.
  const double scale =
      Double(static_cast<uint64_t>(expadjust + static_cast<int>(kExponentBias))
             << 52);
  result = result * scale;

  if (result > Double(kLargest)) {
    return Double(kInfinityBits);
  }
  return result;
}

}  // namespace xrio
