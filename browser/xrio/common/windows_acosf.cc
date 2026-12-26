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

// acosf as Windows' C library computes it on x64 with FMA3: a port of AMD's C
// acosf (amd/win-libm, acosf.c), step for step, with the C runtime's error
// handler returning the value handed to it. For |x| < 1/2 it is
// pi/2 - asin(x), with asin(x) = x + x^3 R(x^2) and R a rational minimax
// approximation; above, it is 2 asin(sqrt((1 - x) / 2)) for positive x and
// pi - 2 asin(sqrt((1 + x) / 2)) for negative x, rebuilt with the low bits
// carried apart. Each operation is computed in the type the C code computes
// it in, float or double.
//
// Windows' results show five of the C code's multiply-adds fused into one
// operation that rounds once, where the C code as written rounds the product
// and the sum apart: the four of the rational approximation and 2 y u in
// 2 c + 2 y u. Each is a std::fma below, and every other operation is left
// as the C code writes it.
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

constexpr uint32_t kSignBit = 0x80000000;
constexpr uint32_t kExponentBits = 0x7f800000;
constexpr uint32_t kInfinity = 0x7f800000;
constexpr uint32_t kQuietBit = 0x00400000;
// The x64 default NaN, which Windows' library returns for an argument out of
// its domain.
constexpr uint32_t kIndefinite = 0xffc00000;
constexpr int kExponentShift = 23;
constexpr int kExponentBias = 127;

// pi/2 rounded to float.
constexpr uint32_t kPiBy2Float = 0x3fc90fdb;
constexpr uint64_t kPi = 0x400921fb54442d18;
constexpr uint64_t kPiBy2Head = 0x3ff921fb54442d18;
// The part of pi/2 that kPiBy2Head leaves out, carried apart so that the
// result keeps its last bits.
constexpr uint64_t kPiBy2Tail = 0x3c91a62633145c07;

// (asin(y) - y) / y as r P(r) / Q(r), r = y^2: P's coefficients from r^0 up,
// then Q's.
constexpr uint32_t kP0 = 0x3e3c94dc;
constexpr uint32_t kP1 = 0xbd678bdd;
constexpr uint32_t kP2 = 0xbc5b3fe1;
constexpr uint32_t kP3 = 0x3b81ce6b;
constexpr uint32_t kQ0 = 0x3f8d6fa5;
constexpr uint32_t kQ1 = 0x3f561f0d;

// Keeps the leading 8 bits of a significand, whose square is exact.
constexpr uint32_t kHighHalf = 0xffff0000;

}  // namespace

float WindowsAcosf(float x) {
  const uint32_t ux = std::bit_cast<uint32_t>(x);
  const uint32_t aux = ux & ~kSignBit;
  const bool xneg = (ux & kSignBit) != 0;
  const int xexp =
      static_cast<int>((ux & kExponentBits) >> kExponentShift) - kExponentBias;

  if (aux > kInfinity) {
    // A NaN comes back quiet, with its sign and payload.
    return Float(ux | kQuietBit);
  }
  if (xexp < -26) {
    // Below 2^-26, and for every subnormal, acos(x) rounds to pi/2.
    return Float(kPiBy2Float);
  }
  if (xexp >= 0) {
    if (x == 1.0f) {
      return 0.0f;
    }
    if (x == -1.0f) {
      return static_cast<float>(Double(kPi));
    }
    return Float(kIndefinite);
  }

  float y = xneg ? -x : x;
  // From |x| = 1/2 up, asin is taken of sqrt((1 - |x|) / 2), which lies below
  // 1/2.
  const bool transform = xexp >= -1;
  float r;
  float s = 0.0f;
  if (transform) {
    const float one_minus_y = 1.0f - y;
    r = 0.5f * one_minus_y;
    s = std::sqrt(r);
    y = s;
  } else {
    r = y * y;
  }

  // The C code writes P's innermost step as p2 - p3 r.
  float p = std::fma(-Float(kP3), r, Float(kP2));
  p = std::fma(p, r, Float(kP1));
  p = std::fma(p, r, Float(kP0));
  const float numerator = r * p;
  // And Q as q0 - q1 r.
  const float q = std::fma(-Float(kQ1), r, Float(kQ0));
  const float u = numerator / q;

  if (transform) {
    if (xneg) {
      // pi - 2 (s + (y u - tail)), with y u rounded to float before it
      // widens, as the C code computes it and as Windows' results show.
      const float yu = y * u;
      double t = static_cast<double>(yu) - Double(kPiBy2Tail);
      t = static_cast<double>(s) + t;
      const double twice = 2.0 * t;
      return static_cast<float>(Double(kPi) - twice);
    }
    // 2 asin(s) with s split as s1 + c, s1 the leading bits of s and c the
    // rest of sqrt(r): 2 s1 + (2 c + 2 y u).
    const float s1 = Float(std::bit_cast<uint32_t>(s) & kHighHalf);
    const float s1_squared = s1 * s1;
    const float residue = r - s1_squared;
    const float s_plus_s1 = s + s1;
    const float c = residue / s_plus_s1;
    const float twice_s1 = 2.0f * s1;
    const float twice_c = 2.0f * c;
    const float twice_y = 2.0f * y;
    const float low = std::fma(twice_y, u, twice_c);
    return twice_s1 + low;
  }
  // pi/2 - (x - (tail - x u)), with x u rounded to float before it widens, as
  // the C code computes it and as Windows' results show.
  const float xu = x * u;
  double t = Double(kPiBy2Tail) - static_cast<double>(xu);
  t = static_cast<double>(x) - t;
  return static_cast<float>(Double(kPiBy2Head) - t);
}

}  // namespace xrio
