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

// tanf as Windows x64 computes it on a processor with FMA3: a port of the FMA3
// path of AMD's tanf (amd/win-libm, tanf.asm), step for step, with its
// special-value handler (sincos_special.c). The argument is taken to double,
// and the result rounded to float once. Each statement is one instruction of
// the original, so that no compiler fuses or reorders an operation the
// original rounds on its own, and std::fma stands exactly where it fuses.
#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_sinf_reduction.h"

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

// tan(r) = r + r^3 (c0 + c1 r^2) / (d0 + d1 r^2 + d2 r^4): c0, c1, d0, d1, d2.
constexpr std::array<uint64_t, 5> kTan = {
    0x3fd8a8b0da56cb17, 0xbf919dba6efd6aad, 0x3ff27e84a3e73a2e,
    0xbfe07266d7b3511b, 0x3f92e29003c692d9,
};

constexpr uint32_t kFloatInfinity = 0x7f800000;
constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kOneThird = 0x3fd5555555555555;
constexpr uint64_t kMinusOne = 0xbff0000000000000;
constexpr uint64_t kTwoToMinus27 = 0x3e40000000000000;
constexpr uint64_t kTwoToMinus13 = 0x3f20000000000000;
constexpr uint64_t kPiBy4 = 0x3fe921fb54442d18;
// 3373259264: from it on, tanf reduces through the bits of 2/pi.
constexpr uint64_t kLargeArgument = 0x41e921fb40000000;

// tan(r) for r in about [-pi/4, pi/4].
double TanOfReduced(double r) {
  double square = r * r;
  double numerator = Double(kTan[1]);
  numerator = std::fma(numerator, square, Double(kTan[0]));
  double denominator = Double(kTan[4]);
  denominator = std::fma(denominator, square, Double(kTan[3]));
  denominator = std::fma(denominator, square, Double(kTan[2]));
  numerator = numerator / denominator;
  square = square * r;
  return std::fma(square, numerator, r);
}

}  // namespace

float WindowsTanf(float x) {
  const uint32_t x_bits = std::bit_cast<uint32_t>(x);
  if ((x_bits & kFloatInfinity) == kFloatInfinity) {
    return SinCosfSpecial(x);
  }
  const double value = x;
  const uint64_t magnitude = Bits(value) & ~kSignBit;
  if (magnitude <= kPiBy4) {
    if (magnitude >= kTwoToMinus13) {
      return static_cast<float>(TanOfReduced(value));
    }
    if (magnitude >= kTwoToMinus27) {
      // x + x^3 / 3.
      double cube = value * value;
      cube = cube * value;
      return static_cast<float>(std::fma(cube, Double(kOneThird), value));
    }
    return x;
  }

  const TrigfRemainder reduced = ReduceTrigf(Double(magnitude), kLargeArgument);
  double result = TanOfReduced(reduced.r);
  // tan(r + pi/2) = -1 / tan(r).
  if ((reduced.region & 1) != 0) {
    result = Double(kMinusOne) / result;
  }
  // tan(-x) = -tan(x).
  result = Double(Bits(result) ^ (Bits(value) & kSignBit));
  return static_cast<float>(result);
}

}  // namespace xrio
