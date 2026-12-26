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

// cosf as Windows x64 computes it on a processor with FMA3: a port of the FMA3
// path of AMD's cosf (amd/win-libm, cosf.asm, with its coefficients from
// Lsincosf_array.asm), step for step, with its special-value handler
// (sincos_special.c) and the reduction of remainder_piby2_forFMA3.asm. The
// argument is taken to double, and the result rounded to float once. Each
// statement is one instruction of the original, so that no compiler fuses or
// reorders an operation the original rounds on its own, and std::fma stands
// exactly where it fuses.
#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_sin_reduction.h"
#include "xrio/common/windows_sinf_reduction.h"

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

// The Taylor coefficients of cos, from x^4 / 4! to -x^10 / 10!.
constexpr std::array<uint64_t, 4> kCos = {
    0x3fa5555555555555,
    0xbf56c16c16c16c16,
    0x3efa01a01a01a019,
    0xbe927e4fb7789f5c,
};

constexpr uint32_t kFloatInfinity = 0x7f800000;
constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kOne = 0x3ff0000000000000;
constexpr uint64_t kOneHalf = 0x3fe0000000000000;
constexpr uint64_t kMinNormal = 0x0010000000000000;
constexpr uint64_t kTwoToMinus13 = 0x3f20000000000000;
constexpr uint64_t kTwoToMinus7 = 0x3f80000000000000;
constexpr uint64_t kPiBy4 = 0x3fe921fb54442d18;
// 3373259520: from it on, cosf reduces through the bits of 2/pi. Below it the
// original branches to a second comparison with the same value, before its
// call to the reduction of Boldo, Daumas and Li, which that comparison never
// reaches.
constexpr uint64_t kLargeArgument = 0x41e921fb60000000;

// cos(r) for r in about [-pi/4, pi/4]. sinf.asm fuses the first two terms
// instead.
double CosOfReduced(double r) {
  double head = Double(kOne);
  double power = r * r;
  const double half_square = power * Double(kOneHalf);
  head = head - half_square;
  double sum = Double(kCos[2]);
  sum = std::fma(power, Double(kCos[3]), sum);
  sum = std::fma(sum, power, Double(kCos[1]));
  sum = std::fma(sum, power, Double(kCos[0]));
  power = power * power;
  return std::fma(sum, power, head);
}

}  // namespace

float WindowsCosf(float x) {
  const uint32_t x_bits = std::bit_cast<uint32_t>(x);
  if ((x_bits & kFloatInfinity) == kFloatInfinity) {
    return SinCosfSpecial(x);
  }
  const double value = x;
  const uint64_t magnitude = Bits(value) & ~kSignBit;
  if (magnitude <= kPiBy4) {
    if (magnitude >= kTwoToMinus7) {
      return static_cast<float>(CosOfReduced(value));
    }
    if (magnitude >= kTwoToMinus13) {
      // 1 - x^2 / 2.
      const double half = value * Double(kOneHalf);
      return static_cast<float>(std::fma(-half, value, Double(kOne)));
    }
    // The original adds the smallest normal double to raise the inexact flag,
    // which leaves 1.
    return static_cast<float>(Double(kOne) + Double(kMinNormal));
  }

  const double absolute = Double(magnitude);
  uint64_t region = 0;
  double r = 0;
  if (magnitude >= kLargeArgument) {
    const PiBy2Remainder remainder = RemainderPiBy2Fma3(absolute);
    r = remainder.head;
    region = remainder.region;
  } else {
    const TrigfRemainder remainder = ReduceTrigfModerate(absolute);
    r = remainder.r;
    region = remainder.region;
  }
  double result = (region & 1) != 0 ? SinfPolynomial(r) : CosOfReduced(r);
  // In regions 1 and 2 the cosine is minus the polynomial's result: bit 1 of
  // region + 1 is set there, and it becomes the sign.
  region = region + 1;
  region = region >> 1;
  region = region << 63;
  result = Double(Bits(result) ^ region);
  return static_cast<float>(result);
}

}  // namespace xrio
