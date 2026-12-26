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

// sin as Windows x64 computes it on a processor with FMA3: a port of the FMA3
// path of AMD's sin (amd/win-libm, sin.asm, with its coefficients from
// Lsincos_array.asm), step for step, with its special-value handler
// (sincos_special.c). Each statement is one instruction of the original, so
// that no compiler fuses or reorders an operation the original rounds on its
// own, and std::fma stands exactly where it fuses.
#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_sin_reduction.h"

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// The Taylor coefficients of cos, from x^4 / 4! on, and of sin, from
// -x^3 / 3! on, adjusted for the interval.
constexpr std::array<uint64_t, 6> kCos = {
    0x3fa5555555555555, 0xbf56c16c16c16967, 0x3efa01a019f4ec91,
    0xbe927e4fa17f667b, 0x3e21eeb690382eec, 0xbda907db47258aa7,
};
constexpr std::array<uint64_t, 6> kSin = {
    0xbfc5555555555555, 0x3f81111111110bb3, 0xbf2a01a019e83e5c,
    0x3ec71de3796cde01, 0xbe5ae600b42fdfa7, 0x3de5e0b2f9a43bb8,
};

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kInfinity = 0x7ff0000000000000;
constexpr uint64_t kMantissaMask = 0x000fffffffffffff;
constexpr uint64_t kQuietBit = 0x0008000000000000;
// The NaN that an invalid operation gives on x64, its sign set.
constexpr uint64_t kDefaultNaN = 0xfff8000000000000;
constexpr uint64_t kOne = 0x3ff0000000000000;
constexpr uint64_t kOneHalf = 0x3fe0000000000000;
constexpr uint64_t kOneSixth = 0x3fc5555555555555;
constexpr uint64_t kTwoToMinus27 = 0x3e40000000000000;
constexpr uint64_t kTwoToMinus13 = 0x3f20000000000000;
constexpr uint64_t kPiBy4 = 0x3fe921fb54442d18;
// 2e7: below it the reduction of Boldo, Daumas and Li is exact enough.
constexpr uint64_t kModerateArgument = 0x417312d000000000;

// An infinity gives the default NaN, and a NaN comes back quiet, with its sign
// and payload.
double SinCosSpecial(double x) {
  const uint64_t bits = std::bit_cast<uint64_t>(x);
  if ((bits & kMantissaMask) == 0) {
    return Double(kDefaultNaN);
  }
  return Double(bits | kQuietBit);
}

// sin(x + xx) for x + xx in [-pi/4, pi/4].
double SinOfReduced(double x, double xx) {
  const double x2 = x * x;
  double r = Double(kSin[5]);
  r = std::fma(r, x2, Double(kSin[4]));
  r = std::fma(r, x2, Double(kSin[3]));
  r = std::fma(r, x2, Double(kSin[2]));
  r = std::fma(r, x2, Double(kSin[1]));
  const double x3 = x * x2;
  double sum = x3 * r;
  const double half_xx = xx * Double(kOneHalf);
  sum = half_xx - sum;
  sum = x2 * sum;
  sum = sum - xx;
  sum = std::fma(-x3, Double(kSin[0]), sum);
  return x - sum;
}

// cos(x + xx) for x + xx in [-pi/4, pi/4].
double CosOfReduced(double x, double xx) {
  const double one = Double(kOne);
  const double x2 = x * x;
  const double r = x2 * Double(kOneHalf);
  const double t = one - r;
  double low = one - t;
  low = low - r;
  double sum = Double(kCos[5]);
  low = std::fma(-x, xx, low);
  const double x4 = x2 * x2;
  sum = std::fma(sum, x2, Double(kCos[4]));
  sum = std::fma(sum, x2, Double(kCos[3]));
  sum = std::fma(sum, x2, Double(kCos[2]));
  sum = std::fma(sum, x2, Double(kCos[1]));
  sum = std::fma(sum, x2, Double(kCos[0]));
  sum = std::fma(sum, x4, low);
  return sum + t;
}

}  // namespace

double WindowsSin(double x) {
  const uint64_t bits = std::bit_cast<uint64_t>(x);
  const uint64_t magnitude = bits & ~kSignBit;
  if (magnitude < kPiBy4) {
    if (magnitude >= kTwoToMinus13) {
      const double x2 = x * x;
      double r = Double(kSin[5]);
      r = std::fma(r, x2, Double(kSin[4]));
      r = std::fma(r, x2, Double(kSin[3]));
      r = std::fma(r, x2, Double(kSin[2]));
      r = std::fma(r, x2, Double(kSin[1]));
      const double x3 = x * x2;
      r = std::fma(r, x2, Double(kSin[0]));
      return std::fma(x3, r, x);
    }
    if (magnitude >= kTwoToMinus27) {
      double x3 = x * x;
      x3 = x3 * x;
      return std::fma(-x3, Double(kOneSixth), x);
    }
    return x;
  }
  if (magnitude >= kInfinity) {
    return SinCosSpecial(x);
  }

  const double absolute = Double(magnitude);
  const PiBy2Remainder remainder = magnitude < kModerateArgument
                                       ? RemainderPiBy2Fma3Bdl(absolute)
                                       : RemainderPiBy2Fma3(absolute);
  const double result = (remainder.region & 1) != 0
                            ? CosOfReduced(remainder.head, remainder.tail)
                            : SinOfReduced(remainder.head, remainder.tail);
  // sin(-x) = -sin(x), and the regions 2 and 3 lie a half turn on.
  uint64_t sign = (remainder.region & 2) != 0 ? kSignBit : 0;
  sign = sign ^ (bits & kSignBit);
  return Double(std::bit_cast<uint64_t>(result) ^ sign);
}

}  // namespace xrio
