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

// The reductions by pi/2 of AMD's FMA3 trigonometric functions (amd/win-libm,
// remainder_piby2_forFMA3.asm, with the bits of 2/pi from L2_by_pi_bits.asm),
// step for step. Each statement is one instruction of the original, so that no
// compiler fuses or reorders an operation the original rounds on its own, and
// std::fma stands exactly where it fuses. The integer steps keep the
// processor's own rules where C++ has none: a shift count is taken modulo 64,
// and a bit scan of zero leaves its destination as it was.
#include "xrio/common/windows_sin_reduction.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// The bits of 2/pi, least significant byte first, so that eight bytes read
// little-endian from an offset give 64 of them.
constexpr std::array<uint8_t, 158> kTwoByPiBits = {
    224, 241, 27,  193, 12,  88,  33,  116, 53,  126, 196, 126, 237, 175, 169,
    75,  74,  41,  222, 231, 28,  244, 236, 197, 151, 175, 31,  235, 158, 212,
    181, 168, 127, 121, 154, 253, 24,  61,  221, 38,  44,  159, 60,  251, 217,
    180, 125, 180, 41,  104, 45,  70,  188, 188, 63,  96,  22,  120, 255, 95,
    226, 127, 236, 160, 228, 247, 46,  126, 17,  114, 210, 231, 76,  13,  230,
    88,  71,  230, 4,   249, 125, 209, 154, 192, 113, 166, 19,  18,  237, 186,
    212, 215, 8,   162, 251, 156, 166, 196, 114, 172, 119, 248, 115, 72,  70,
    39,  168, 187, 36,  25,  128, 75,  55,  9,   233, 184, 145, 220, 134, 21,
    239, 122, 175, 142, 69,  249, 7,   65,  14,  241, 100, 86,  138, 109, 3,
    119, 211, 212, 71,  95,  157, 240, 167, 84,  16,  57,  185, 13,  230, 139,
    2,   0,   0,   0,   0,   0,   0,   0,
};

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kImpliedBit = uint64_t{1} << 52;
constexpr uint64_t kHeadMask = 0xfffffffff8000000;
constexpr uint64_t kPiBy2Lead = 0x3ff921fb54442d18;
constexpr uint64_t kPiBy2Part1 = 0x3ff921fb50000000;
constexpr uint64_t kPiBy2Part2 = 0x3e5110b460000000;
constexpr uint64_t kPiBy2Part3 = 0x3c91a62633145c06;

// For the reduction of Boldo, Daumas and Li: 2/pi, pi/2 in three parts, and
// sigma = 3 * 2^51, whose addition rounds a product to an integer.
constexpr uint64_t kTwoByPi = 0x3fe45f306dc9c883;
constexpr uint64_t kPiBy2Xc1 = 0x3ff921fb54442d18;
constexpr uint64_t kPiBy2Xc2 = 0x3c91a62633145c00;
constexpr uint64_t kPiBy2Xc3 = 0x397b839a252049c0;
constexpr uint64_t kSigma = 0x4338000000000000;

}  // namespace

uint64_t TwoByPiBits(uint64_t offset) {
  uint64_t bits = 0;
  for (uint64_t i = 8; i-- > 0;) {
    bits = (bits << 8) | kTwoByPiBits.at(offset + i);
  }
  return bits;
}

namespace x64 {

// From 32-bit halves, so that it builds on every compiler.
WideProduct Multiply(uint64_t a, uint64_t b) {
  const uint64_t a_low = a & 0xffffffff;
  const uint64_t a_high = a >> 32;
  const uint64_t b_low = b & 0xffffffff;
  const uint64_t b_high = b >> 32;
  const uint64_t low_low = a_low * b_low;
  const uint64_t low_high = a_low * b_high;
  const uint64_t high_low = a_high * b_low;
  const uint64_t high_high = a_high * b_high;
  const uint64_t middle =
      (low_low >> 32) + (low_high & 0xffffffff) + (high_low & 0xffffffff);
  return {(middle << 32) | (low_low & 0xffffffff),
          high_high + (low_high >> 32) + (high_low >> 32) + (middle >> 32)};
}

uint64_t ShiftLeft(uint64_t value, uint64_t count) {
  return value << (count & 63);
}

uint64_t ShiftRight(uint64_t value, uint64_t count) {
  return value >> (count & 63);
}

uint64_t BitScanReverse(uint64_t value, uint64_t unchanged) {
  if (value == 0) {
    return unchanged;
  }
  return 63 - static_cast<uint64_t>(std::countl_zero(value));
}

}  // namespace x64

PiBy2Remainder RemainderPiBy2Fma3Bdl(double x) {
  // Boldo, Daumas and Li, "Formally Verified Argument Reduction With a Fused
  // Multiply-Add", IEEE Trans. Comp., vol. 58, no. 8, August 2009: z from
  // sigma by their formula 3.1, the reduction by their algorithm 5.1,
  // extended.
  const double sigma = Double(kSigma);
  double z = std::fma(x, Double(kTwoByPi), sigma);
  z = z - sigma;
  const uint64_t region = static_cast<uint32_t>(static_cast<int32_t>(z));
  const double u = std::fma(-z, Double(kPiBy2Xc1), x);
  const double p1 = z * Double(kPiBy2Xc2);
  const double p2 = std::fma(z, Double(kPiBy2Xc2), -p1);
  const double t1 = u - p1;
  double t2 = u - t1;
  t2 = t2 - p1;
  const double v1 = std::fma(-z, Double(kPiBy2Xc2), u);
  double v2 = t1 - v1;
  v2 = v2 + t2;
  v2 = v2 - p2;
  const double tail = std::fma(-z, Double(kPiBy2Xc3), v2);
  return {v1, tail, region & 3};
}

PiBy2Remainder RemainderPiBy2Fma3(double x) {
  using x64::BitScanReverse;
  using x64::Multiply;
  using x64::ShiftLeft;
  using x64::ShiftRight;
  using x64::WideProduct;
  const uint64_t x_bits = std::bit_cast<uint64_t>(x);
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
  // highest set bit lies at bit 52 of high.
  count = point_exponent + 10;
  high = ShiftLeft(high, count);
  high = ShiftRight(high, count);
  count = count - 64;
  exponent = count;
  count = BitScanReverse(high, count);
  if (high == 0) {
    high = middle;
    middle = low;
    low = 0;
    count = BitScanReverse(high, count);
    exponent = exponent - 64;
  }
  exponent = exponent + count;
  count = count - 52;
  if (static_cast<int64_t>(count) > 0) {
    low = high;
    high = ShiftRight(high, count);
    middle = ShiftRight(middle, count);
    count = 64 - count;
    low = ShiftLeft(low, count);
    middle = middle | low;
  } else if (static_cast<int64_t>(count) < 0) {
    count = 0 - count;
    uint64_t spill = middle;
    high = ShiftLeft(high, count);
    middle = ShiftLeft(middle, count);
    count = 64 - count;
    spill = ShiftRight(spill, count);
    high = high | spill;
    low = ShiftRight(low, count);
    middle = middle | low;
  }

  // The fraction as a double, f, and the bits after it as a second, ff.
  exponent = exponent + 1023;
  high = high & ~kImpliedBit;
  count = exponent;
  high = high | sign;
  count = ShiftLeft(count, 52);
  high = high | count;
  const double f = Double(high);
  count = BitScanReverse(middle, count);
  count = 64 - count;
  middle = ShiftLeft(middle, count);
  middle = ShiftRight(middle, 12);
  count = count + 52;
  exponent = exponent - count;
  exponent = ShiftLeft(exponent, 52);
  middle = middle | sign;
  middle = middle | exponent;
  const double ff = Double(middle);

  // (f + ff) * pi/2, as a sum of two doubles.
  const double f_head = Double(std::bit_cast<uint64_t>(f) & kHeadMask);
  const double f_tail = f - f_head;
  const double c = f * Double(kPiBy2Lead);
  double cc = f_head * Double(kPiBy2Part1);
  cc = cc - c;
  cc = std::fma(f_tail, Double(kPiBy2Part1), cc);
  cc = std::fma(f_head, Double(kPiBy2Part2), cc);
  cc = std::fma(f_tail, Double(kPiBy2Part2), cc);
  double ff_term = ff * Double(kPiBy2Lead);
  ff_term = std::fma(f, Double(kPiBy2Part3), ff_term);
  cc = cc + ff_term;
  const double head = c + cc;
  double tail = c - head;
  tail = tail + cc;
  return {head, tail, region};
}

}  // namespace xrio
