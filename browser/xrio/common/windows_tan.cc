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

// tan as Windows x64 computes it on a processor with FMA3: a port of the FMA3
// path of AMD's tan (amd/win-libm, tan.asm), step for step, with its
// special-value handler (sincos_special.c). Each statement is one instruction
// of the original, so that no compiler fuses or reorders an operation the
// original rounds on its own, and std::fma stands exactly where it fuses.
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_sin_reduction.h"

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kHalfMask = 0xffffffff00000000;
constexpr uint64_t kInfinity = 0x7ff0000000000000;
constexpr uint64_t kQuietBit = 0x0008000000000000;
// The C library's "indefinite" NaN, which an infinite argument gives.
constexpr uint64_t kIndefinite = 0xfff8000000000000;
constexpr uint64_t kPiBy4Lead = 0x3fe921fb54442d18;
constexpr uint64_t kPiBy4Tail = 0x3c81a62633145c06;
constexpr uint64_t kPoint68 = 0x3fe5c28f5c28f5c3;
constexpr uint64_t kMinusPoint68 = 0xbfe5c28f5c28f5c3;
// 2e7: below it the shorter reduction is exact enough.
constexpr uint64_t kModerateArgument = 0x417312d000000000;

// tan(x) = x + x * r * p(r) / q(r), r = x * x, on [-0.68, 0.68].
constexpr uint64_t kP0 = 0x3fd7d50f6638564a;
constexpr uint64_t kP2 = 0xbf977c24c7569abb;
constexpr uint64_t kP4 = 0x3f2d5daf289c385a;
constexpr uint64_t kQ0 = 0x3ff1dfcb8caa40b8;
constexpr uint64_t kQ2 = 0xbfe08046499eb90f;
constexpr uint64_t kQ4 = 0x3f9ab0f4f80a0acf;
constexpr uint64_t kQ6 = 0xbf2e7517ef6d98f8;

// For |x| < pi/4, where no reduction runs. The original's sign comes out of
// the arithmetic itself here.
double TanOfSmall(double x) {
  double transform = 0.0;
  if (x > Double(kPoint68)) {
    // tan(x) = (1 - tan(pi/4 - x)) / (1 + tan(pi/4 - x)) keeps the
    // approximation within [-0.68, 0.68].
    transform = 1.0;
    x = Double(kPiBy4Lead) - x;
    x = x + Double(kPiBy4Tail);
  } else if (x < Double(kMinusPoint68)) {
    transform = -1.0;
    x = Double(kPiBy4Lead) + x;
    x = x + Double(kPiBy4Tail);
  }
  double q = Double(kQ6);
  double p = Double(kP4);
  const double r = x * x;
  q = std::fma(q, r, Double(kQ4));
  p = std::fma(p, r, Double(kP2));
  q = std::fma(q, r, Double(kQ2));
  p = std::fma(p, r, Double(kP0));
  q = std::fma(q, r, Double(kQ0));
  double ratio = p / q;
  ratio = ratio * r;
  const double t = std::fma(x, ratio, x);
  if (transform == 0.0) {
    return t;
  }
  const double one_plus_t = t + 1.0;
  const double quotient = t / one_plus_t;
  const double result = std::fma(-quotient, 2.0, 1.0);
  return result * transform;
}

// For |x| >= pi/4, finite: x + xx is |x| reduced by pi/2, region the number
// of pi/2 taken away. Returns tan(|x|).
double TanOfReduced(double x, double xx, uint64_t region) {
  double transform = 0.0;
  if (x > Double(kPoint68)) {
    transform = 1.0;
    x = Double(kPiBy4Lead) - x;
    const double xl = Double(kPiBy4Tail) - xx;
    x = x + xl;
    xx = 0.0;
  } else if (x < Double(kMinusPoint68)) {
    transform = -1.0;
    x = Double(kPiBy4Lead) + x;
    const double xl = Double(kPiBy4Tail) + xx;
    x = x + xl;
    xx = 0.0;
  }
  const double x_squared = x * x;
  const double x_xx = xx * x;
  const double r = std::fma(x_xx, 2.0, x_squared);
  double p = std::fma(Double(kP4), r, Double(kP2));
  p = std::fma(p, r, Double(kP0));
  double q = std::fma(Double(kQ6), r, Double(kQ4));
  q = std::fma(q, r, Double(kQ2));
  q = std::fma(q, r, Double(kQ0));
  double ratio = p / q;
  ratio = ratio * r;
  const double t2 = std::fma(x, ratio, xx);
  const double t = x + t2;

  const bool recip = (region & 1) != 0;
  if (transform != 0.0) {
    // An odd region gives -1 / tan(x + xx), which the identity turns into
    // 2t / (t - 1) - 1.
    if (recip) {
      const double t_minus_one = t - 1.0;
      const double quotient = t / t_minus_one;
      const double result = std::fma(quotient, 2.0, -1.0);
      return result * transform;
    }
    const double t_plus_one = t + 1.0;
    const double quotient = t / t_plus_one;
    const double result = std::fma(-quotient, 2.0, 1.0);
    return result * transform;
  }
  if (!recip) {
    return t;
  }
  // -1 / (x + t2), with the high halves of t and of -1 / t carrying the
  // error of the division.
  const double z1 = Double(Bits(t) & kHalfMask);
  double z2 = z1 - x;
  z2 = t2 - z2;
  const double reciprocal = -1.0 / t;
  const double reciprocal_top = Double(Bits(reciprocal) & kHalfMask);
  double u = std::fma(reciprocal_top, z1, 1.0);
  u = std::fma(z2, reciprocal_top, u);
  u = std::fma(reciprocal, u, reciprocal_top);
  return u;
}

}  // namespace

double WindowsTan(double x) {
  const uint64_t bits = Bits(x);
  const uint64_t magnitude = bits & ~kSignBit;
  if (magnitude < kPiBy4Lead) {
    return TanOfSmall(x);
  }
  if (magnitude >= kInfinity) {
    if ((magnitude & ~kInfinity) == 0) {
      return Double(kIndefinite);
    }
    // A NaN comes back quiet, with its sign and payload.
    return Double(bits | kQuietBit);
  }
  const double absolute = Double(magnitude);
  const PiBy2Remainder remainder =
      magnitude < kModerateArgument ? RemainderPiBy2Fma3Bdl(absolute)
                                    : RemainderPiBy2Fma3(absolute);
  const double result =
      TanOfReduced(remainder.head, remainder.tail, remainder.region);
  // tan(-x) = -tan(x), by the input's sign bit alone.
  return Double(Bits(result) ^ (bits & kSignBit));
}

}  // namespace xrio
