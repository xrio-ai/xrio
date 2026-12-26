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

// acos as Windows' C library computes it on x64: a port of AMD's C acos
// (win-libm, acos.c), step for step. For |x| < 1/2 it is pi/2 - asin(x), with
// asin(x) = x + x^3 R(x^2) and R a rational minimax approximation; above, it
// is 2 asin(sqrt((1 - x) / 2)) for positive x and
// pi - 2 asin(sqrt((1 + x) / 2)) for negative x, rebuilt with the low bits
// carried apart.
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// Each a * b + c of the C source goes through here, and only those. Windows'
// library on a processor with FMA3 fuses every one of them, as its results
// show; on one without, it gives them unfused.
double MultiplyAdd(double a, double b, double c) {
  return std::fma(a, b, c);
}

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kExponentBits = 0x7ff0000000000000;
constexpr uint64_t kInfinity = 0x7ff0000000000000;
constexpr uint64_t kQuietBit = 0x0008000000000000;
// The x64 default NaN, which Windows' library returns for an argument out of
// its domain.
constexpr uint64_t kIndefinite = 0xfff8000000000000;
constexpr int kExponentShift = 52;
constexpr int kExponentBias = 1023;

constexpr uint64_t kPi = 0x400921fb54442d18;
constexpr uint64_t kPiBy2 = 0x3ff921fb54442d18;
// The part of pi/2 that kPiBy2 leaves out, carried apart so that the result
// keeps its last bits.
constexpr uint64_t kPiBy2Tail = 0x3c91a62633145c07;

// (asin(x) - x) / x as P(r) / Q(r), r = x^2: P's coefficients from r^1 up,
// with P(r) = r (p0 + p1 r + ... + p5 r^5), then Q's from r^0 up.
constexpr uint64_t kP0 = 0x3fcd1e4180029834;
constexpr uint64_t kP1 = 0xbfdc7b297e269eac;
constexpr uint64_t kP2 = 0x3fd1a2bec1b7ef59;
constexpr uint64_t kP3 = 0xbfac28d390c29690;
constexpr uint64_t kP4 = 0x3f51e5f887a62135;
constexpr uint64_t kP5 = 0x3f0951665d321061;
constexpr uint64_t kQ0 = 0x3ff5d6b12001f228;
constexpr uint64_t kQ1 = 0xc00a4646f903cdea;
constexpr uint64_t kQ2 = 0x40062021571dccfc;
constexpr uint64_t kQ3 = 0xbfee324ab418f78d;
constexpr uint64_t kQ4 = 0x3fbb1a422982ce76;

// Keeps the leading 21 bits of a significand, whose square is exact.
constexpr uint64_t kHighWord = 0xffffffff00000000;

}  // namespace

double WindowsAcos(double x) {
  const uint64_t ux = std::bit_cast<uint64_t>(x);
  const uint64_t aux = ux & ~kSignBit;
  const bool xneg = (ux & kSignBit) != 0;
  const int xexp =
      static_cast<int>((ux & kExponentBits) >> kExponentShift) - kExponentBias;

  if (aux > kInfinity) {
    // A NaN comes back quiet, with its sign and payload.
    return Double(ux | kQuietBit);
  }
  if (xexp < -56) {
    // Below 2^-56, and for every subnormal, acos(x) rounds to pi/2.
    return Double(kPiBy2);
  }
  if (xexp >= 0) {
    if (x == 1.0) {
      return 0.0;
    }
    if (x == -1.0) {
      return Double(kPi);
    }
    return Double(kIndefinite);
  }

  double y = xneg ? -x : x;
  // From |x| = 1/2 up, asin is taken of sqrt((1 - |x|) / 2), which lies below
  // 1/2.
  const bool transform = xexp >= -1;
  double r;
  double s = 0.0;
  if (transform) {
    r = 0.5 * (1.0 - y);
    s = std::sqrt(r);
    y = s;
  } else {
    r = y * y;
  }

  double p = MultiplyAdd(Double(kP5), r, Double(kP4));
  p = MultiplyAdd(p, r, Double(kP3));
  p = MultiplyAdd(p, r, Double(kP2));
  p = MultiplyAdd(p, r, Double(kP1));
  p = MultiplyAdd(p, r, Double(kP0));
  const double numerator = r * p;
  double q = MultiplyAdd(Double(kQ4), r, Double(kQ3));
  q = MultiplyAdd(q, r, Double(kQ2));
  q = MultiplyAdd(q, r, Double(kQ1));
  q = MultiplyAdd(q, r, Double(kQ0));
  const double u = numerator / q;

  if (transform) {
    if (xneg) {
      // pi - 2 (s + (y u - tail)).
      double t = MultiplyAdd(y, u, -Double(kPiBy2Tail));
      t = s + t;
      return MultiplyAdd(-2.0, t, Double(kPi));
    }
    // 2 asin(s) with s split as s1 + c, s1 the leading bits of s and c the
    // rest of sqrt(r): 2 s1 + (2 c + 2 y u).
    const double s1 = Double(std::bit_cast<uint64_t>(s) & kHighWord);
    const double c = MultiplyAdd(-s1, s1, r) / (s + s1);
    // Of the two products in 2 c + 2 y u, Windows' results show 2 y u fused,
    // not 2 c, which a compiler that contracts the expression as written
    // would fuse.
    const double low = MultiplyAdd(2.0 * y, u, 2.0 * c);
    return MultiplyAdd(2.0, s1, low);
  }
  // pi/2 - (x - (tail - x u)).
  double t = MultiplyAdd(-x, u, Double(kPiBy2Tail));
  t = x - t;
  return Double(kPiBy2) - t;
}

}  // namespace xrio
