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
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// Windows' FMA3 results show each multiply-add of the C code fused into one
// operation that rounds once, where the C code as written rounds the product
// and the sum apart. Every such step goes through here, so that the choice is
// made in one place.
double MultiplyAdd(double a, double b, double c) {
  return std::fma(a, b, c);
}

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kExponentBits = 0x7ff0000000000000;
constexpr uint64_t kInfinity = 0x7ff0000000000000;
constexpr uint64_t kQuietBit = 0x0008000000000000;
// The negative quiet NaN the x64 processor itself gives for an invalid
// operation.
constexpr uint64_t kIndefinite = 0xfff8000000000000;
constexpr uint64_t kHighWord = 0xffffffff00000000;

constexpr uint64_t kHalfPiTail = 0x3c91a62633145c07;
constexpr uint64_t kQuarterPi = 0x3fe921fb54442d18;
constexpr uint64_t kHalfPi = 0x3ff921fb54442d18;

// (asin(x) - x) / x for x in [0, 1/2] as r * P(r) / Q(r), r = x^2, with P / Q
// a rational minimax approximation. Each statement is one operation of the
// original, so that no compiler fuses or reorders a step it rounds alone.
double Ratio(double r) {
  double p = MultiplyAdd(Double(0x3f0951665d321061), r,
                         Double(0x3f51e5f887a62135));
  p = MultiplyAdd(p, r, Double(0xbfac28d390c29690));
  p = MultiplyAdd(p, r, Double(0x3fd1a2bec1b7ef59));
  p = MultiplyAdd(p, r, Double(0xbfdc7b297e269eac));
  p = MultiplyAdd(p, r, Double(0x3fcd1e4180029834));
  double q = MultiplyAdd(Double(0x3fbb1a422982ce76), r,
                         Double(0xbfee324ab418f78d));
  q = MultiplyAdd(q, r, Double(0x40062021571dccfc));
  q = MultiplyAdd(q, r, Double(0xc00a4646f903cdea));
  q = MultiplyAdd(q, r, Double(0x3ff5d6b12001f228));
  const double numerator = r * p;
  return numerator / q;
}

}  // namespace

double WindowsAsin(double x) {
  const uint64_t bits = std::bit_cast<uint64_t>(x);
  const uint64_t magnitude = bits & ~kSignBit;
  const bool negative = (bits & kSignBit) != 0;
  const int exponent = static_cast<int>((bits & kExponentBits) >> 52) - 1023;

  if (magnitude > kInfinity) {
    // A NaN comes back quiet, with its sign and payload.
    return Double(bits | kQuietBit);
  }
  if (exponent < -28) {
    // Below 2^-28, asin(x) rounds to x itself, subnormals and zeros included.
    return x;
  }
  if (exponent >= 0) {
    if (x == 1.0) {
      return Double(kHalfPi);
    }
    if (x == -1.0) {
      return -Double(kHalfPi);
    }
    return Double(kIndefinite);
  }

  double y = negative ? -x : x;
  // From 1/2 up, asin(y) = pi/2 - 2 asin(sqrt((1 - y) / 2)).
  const bool transform = exponent >= -1;
  double r;
  double s = 0.0;
  if (transform) {
    const double one_minus_y = 1.0 - y;
    r = 0.5 * one_minus_y;
    s = std::sqrt(r);
    y = s;
  } else {
    r = y * y;
  }

  const double u = Ratio(r);

  double v;
  if (transform) {
    // s1 is s with its low word clear, so that s1 * s1 is exact and c
    // carries what s1 leaves of sqrt(r).
    const double s1 = Double(std::bit_cast<uint64_t>(s) & kHighWord);
    const double sum = s + s1;
    const double c = MultiplyAdd(-s1, s1, r) / sum;
    const double two_s = 2.0 * s;
    const double tail = MultiplyAdd(-2.0, c, Double(kHalfPiTail));
    const double p = MultiplyAdd(two_s, u, -tail);
    const double q = MultiplyAdd(-2.0, s1, Double(kQuarterPi));
    const double p_minus_q = p - q;
    v = Double(kQuarterPi) - p_minus_q;
  } else {
    // The C code keeps y * u and its sum with y apart, in two statements;
    // Windows' results show them fused all the same.
    v = MultiplyAdd(y, u, y);
  }

  return negative ? -v : v;
}

}  // namespace xrio
