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

// What AMD's FMA3 sinf, cosf and tanf share (amd/win-libm), step for step:
// the reductions by pi/2 that sinf.asm and tanf.asm run inline and cosf.asm
// runs below its cut, the sine polynomial of sinf.asm and cosf.asm with its
// coefficients from Lsincosf_array.asm, and the float special-value handler of
// sincos_special.c. Each statement is one instruction of the original, so that
// no compiler fuses or reorders an operation the original rounds on its own,
// and std::fma stands exactly where it fuses. The bits of 2/pi and the integer
// instructions come from windows_sin_reduction.cc, whose reduction starts with
// the same steps.
#include "xrio/common/windows_sinf_reduction.h"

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

// The Taylor coefficients of sin, from -x^3 / 3! to x^9 / 9!.
constexpr std::array<uint64_t, 4> kSin = {
    0xbfc5555555555555,
    0x3f81111111111111,
    0xbf2a01a01a01a01a,
    0x3ec71de3a556c734,
};

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kImpliedBit = uint64_t{1} << 52;
constexpr uint64_t kOneHalf = 0x3fe0000000000000;
constexpr uint64_t kTwoByPi = 0x3fe45f306dc9c883;
// pi/2 as a head of 33 bits and a tail, Cody and Waite's split.
constexpr uint64_t kPiBy2Head = 0x3ff921fb54400000;
constexpr uint64_t kPiBy2Tail = 0x3dd0b4611a626331;
constexpr uint64_t kPiBy2Lead = 0x3ff921fb54442d18;

constexpr uint32_t kFloatMantissaMask = 0x007fffff;
constexpr uint32_t kFloatQuietBit = 0x00400000;
// The NaN that an invalid operation gives on x64, its sign set.
constexpr uint32_t kFloatDefaultNaN = 0xffc00000;

// The reduction through the bits of 2/pi: the first steps of
// windows_sin_reduction.cc's RemainderPiBy2Fma3, after which the fraction's
// leading double alone is multiplied by pi/2.
TrigfRemainder ReduceTrigfLarge(double magnitude) {
  using x64::BitScanReverse;
  using x64::Multiply;
  using x64::ShiftLeft;
  using x64::ShiftRight;
  using x64::WideProduct;
  const uint64_t x_bits = std::bit_cast<uint64_t>(magnitude);
  uint64_t exponent = (x_bits >> 52) - 1023;

  // 192 bits of 2/pi times the mantissa, keeping the 192 bits around the
  // binary point: high, middle and low.
  const uint64_t last = 134 - (exponent >> 3);
  uint64_t mantissa = (x_bits << 12) >> 12;
  mantissa = mantissa | kImpliedBit;
  WideProduct product = Multiply(TwoByPiBits(last), mantissa);
  uint64_t low = product.low;
  uint64_t carry = product.high;
  product = Multiply(TwoByPiBits(last + 8), mantissa);
  const uint64_t point_exponent = exponent & 7;
  uint64_t middle = product.low + carry;
  carry = product.high + (middle < carry ? 1 : 0);
  product = Multiply(TwoByPiBits(last + 16), mantissa);
  uint64_t high = carry + product.low;

  // The region is the integer part rounded to nearest; a fraction of a half or
  // more is taken from the next integer, so it turns negative and its bits are
  // complemented.
  uint64_t count = 54 - point_exponent;
  uint64_t region = ShiftRight(high, count);
  const uint64_t point_five = ShiftRight(high, count - 1) & 1;
  uint64_t sign = 0;
  if (point_five != 0) {
    high = ~high;
    middle = ~middle;
    low = ~low;
    sign = kSignBit;
  }
  region = region + point_five;
  region = region & 3;

  // The fraction, with its integer bits cleared, normalized so that its
  // highest set bit lies at bit 52 of high. The original shifts the bits after
  // it into middle as well, which nothing then reads.
  count = point_exponent + 10;
  high = ShiftLeft(high, count);
  high = ShiftRight(high, count);
  count = count - 64;
  exponent = count;
  count = BitScanReverse(high, count);
  if (high == 0) {
    high = middle;
    middle = low;
    count = BitScanReverse(high, count);
    exponent = exponent - 64;
  }
  exponent = exponent + count;
  count = count - 52;
  if (static_cast<int64_t>(count) > 0) {
    high = ShiftRight(high, count);
  } else if (static_cast<int64_t>(count) < 0) {
    count = 0 - count;
    uint64_t spill = middle;
    high = ShiftLeft(high, count);
    count = 64 - count;
    spill = ShiftRight(spill, count);
    high = high | spill;
  }

  // The fraction as a double, times pi/2.
  exponent = exponent + 1023;
  high = high & ~kImpliedBit;
  count = exponent;
  high = high | sign;
  count = ShiftLeft(count, 52);
  high = high | count;
  const double fraction = Double(high);
  return {fraction * Double(kPiBy2Lead), region};
}

}  // namespace

TrigfRemainder ReduceTrigfModerate(double magnitude) {
  // n = (int)(|x| * 2/pi + 1/2), within int32 below the cut.
  double rounded = std::fma(magnitude, Double(kTwoByPi), Double(kOneHalf));
  const int32_t quarter_turns = static_cast<int32_t>(rounded);
  const uint64_t region =
      static_cast<uint64_t>(static_cast<int64_t>(quarter_turns)) & 3;
  rounded = static_cast<double>(quarter_turns);
  const double head = std::fma(-rounded, Double(kPiBy2Head), magnitude);
  const double tail = rounded * Double(kPiBy2Tail);
  // The original also forms the remainder's own tail, which none of the three
  // functions reads.
  return {head - tail, region};
}

TrigfRemainder ReduceTrigf(double magnitude, uint64_t large_cut) {
  if (std::bit_cast<uint64_t>(magnitude) >= large_cut) {
    return ReduceTrigfLarge(magnitude);
  }
  return ReduceTrigfModerate(magnitude);
}

double SinfPolynomial(double r) {
  double sum = Double(kSin[2]);
  double power = r * r;
  sum = std::fma(power, Double(kSin[3]), sum);
  sum = std::fma(sum, power, Double(kSin[1]));
  sum = std::fma(sum, power, Double(kSin[0]));
  power = r * power;
  return std::fma(sum, power, r);
}

float SinCosfSpecial(float x) {
  uint32_t bits = std::bit_cast<uint32_t>(x);
  if ((bits & kFloatMantissaMask) == 0) {
    return std::bit_cast<float>(kFloatDefaultNaN);
  }
  if ((bits & kFloatQuietBit) != kFloatQuietBit) {
    bits = bits | kFloatQuietBit;
  }
  return std::bit_cast<float>(bits);
}

}  // namespace xrio
