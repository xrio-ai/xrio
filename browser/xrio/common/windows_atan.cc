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
//
// atan as a Windows Session gives it, with Windows' results: a port of AMD's
// atan for Windows (atan.c), step for step.
#include "xrio/common/windows_math.h"

#include <bit>
#include <cmath>
#include <cstdint>

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// Every a * b + c of the source goes through here, so that whether those
// steps round once or twice is one choice for the whole function. Windows'
// library, on a processor with FMA3, rounds each of them once, as a compiler
// that contracts for FMA3 does: its results show it, where the source as
// written rounds each twice. The build itself contracts nothing
// (-ffp-contract=off).
double MultiplyAdd(double a, double b, double c) {
  return std::fma(a, b, c);
}

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kInfinityBits = 0x7ff0000000000000;
constexpr uint64_t kQuietBit = 0x0008000000000000;

// pi/2, the result past the last cut.
constexpr uint64_t kHalfPi = 0x3ff921fb54442d18;

// The source compares the magnitude, a double, with the integer
// 0x4370000000000000 converted to a double, about 4.86e18, where its comment
// means 2^56. Past 2^56 the general path rounds to pi/2 as well, so the cut is
// kept as written.
constexpr uint64_t kHalfPiCut = 0x43d0dc0000000000;

// The reduction's cuts on the magnitude's bits: 39/16, 19/16, 11/16 and 7/16.
constexpr uint64_t kCutInfinity = 0x4003800000000000;
constexpr uint64_t kCutOneAndAHalf = 0x3ff3000000000000;
constexpr uint64_t kCutOne = 0x3fe6000000000000;
constexpr uint64_t kCutHalf = 0x3fdc000000000000;

// atan of infinity, 1.5, 1 and 0.5, each split into a leading and a trailing
// part.
constexpr uint64_t kAtanInfinityLead = 0x3ff921fb54442d18;
constexpr uint64_t kAtanInfinityTrail = 0x3c91a62633145c06;
constexpr uint64_t kAtanOneAndAHalfLead = 0x3fef730bd281f69b;
constexpr uint64_t kAtanOneAndAHalfTrail = 0x3c7007887af0cbbc;
constexpr uint64_t kAtanOneLead = 0x3fe921fb54442d18;
constexpr uint64_t kAtanOneTrail = 0x3c81a62633145c06;
constexpr uint64_t kAtanHalfLead = 0x3fddac670561bb4f;
constexpr uint64_t kAtanHalfTrail = 0x3c7a2b7f222f65e0;

// The Remez(4,4) approximation on [-7/16, 7/16]: the numerator's and the
// denominator's coefficients, constant term first.
constexpr uint64_t kNumerator0 = 0x3fd12bcb0a9169f3;
constexpr uint64_t kNumerator1 = 0x3fdca6be4c993b3c;
constexpr uint64_t kNumerator2 = 0x3fcc3de43db425c0;
constexpr uint64_t kNumerator3 = 0x3f9f2d2116f053f2;
constexpr uint64_t kNumerator4 = 0x3f22a75ce41b9f87;
constexpr uint64_t kDenominator0 = 0x3fe9c1b08fda1eec;
constexpr uint64_t kDenominator1 = 0x3ffd372a17cdf5a0;
constexpr uint64_t kDenominator2 = 0x3ff699c644c48d2e;
constexpr uint64_t kDenominator3 = 0x3fdb2cb05bf9beff;
constexpr uint64_t kDenominator4 = 0x3fa3f197f1e85ed9;

}  // namespace

double WindowsAtan(double x) {
  const uint64_t ux = std::bit_cast<uint64_t>(x);
  const uint64_t aux = ux & ~kSignBit;
  const bool negative = ux != aux;
  const double v = negative ? -x : x;

  // Reduces the magnitude to [-7/16, 7/16], where atan(v) is
  // atan(c) + atan(reduced) for the c of its interval.
  double reduced;
  double lead;
  double trail;
  if (aux > kCutInfinity) {
    if (aux > kInfinityBits) {
      // A NaN comes back quiet, with its sign and payload.
      return Double(ux | kQuietBit);
    }
    if (v > Double(kHalfPiCut)) {
      return negative ? -Double(kHalfPi) : Double(kHalfPi);
    }
    reduced = -1.0 / v;
    lead = Double(kAtanInfinityLead);
    trail = Double(kAtanInfinityTrail);
  } else if (aux > kCutOneAndAHalf) {
    const double numerator = v - 1.5;
    const double denominator = MultiplyAdd(1.5, v, 1.0);
    reduced = numerator / denominator;
    lead = Double(kAtanOneAndAHalfLead);
    trail = Double(kAtanOneAndAHalfTrail);
  } else if (aux > kCutOne) {
    const double numerator = v - 1.0;
    const double denominator = 1.0 + v;
    reduced = numerator / denominator;
    lead = Double(kAtanOneLead);
    trail = Double(kAtanOneTrail);
  } else if (aux > kCutHalf) {
    // 2v is exact, so this step rounds alike in either form.
    const double numerator = MultiplyAdd(2.0, v, -1.0);
    const double denominator = 2.0 + v;
    reduced = numerator / denominator;
    lead = Double(kAtanHalfLead);
    trail = Double(kAtanHalfTrail);
  } else {
    reduced = v;
    lead = 0.0;
    trail = 0.0;
  }

  const double s = reduced * reduced;
  double numerator = MultiplyAdd(Double(kNumerator4), s, Double(kNumerator3));
  numerator = MultiplyAdd(numerator, s, Double(kNumerator2));
  numerator = MultiplyAdd(numerator, s, Double(kNumerator1));
  numerator = MultiplyAdd(numerator, s, Double(kNumerator0));
  double denominator =
      MultiplyAdd(Double(kDenominator4), s, Double(kDenominator3));
  denominator = MultiplyAdd(denominator, s, Double(kDenominator2));
  denominator = MultiplyAdd(denominator, s, Double(kDenominator1));
  denominator = MultiplyAdd(denominator, s, Double(kDenominator0));
  double q = reduced * s;
  q = q * numerator;
  q = q / denominator;

  double z = q - trail;
  z = z - reduced;
  z = lead - z;
  return negative ? -z : z;
}

}  // namespace xrio
