// SPDX-License-Identifier: BSD-3-Clause
// Copyright (C) 2008-2022 Advanced Micro Devices, Inc. All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
// 1. Redistributions of source code must retain the above copyright notice,
//    this list of conditions and the following disclaimer.
// 2. Redistributions in binary form must reproduce the above copyright notice,
//    this list of conditions and the following disclaimer in the documentation
//    and/or other materials provided with the distribution.
// 3. Neither the name of the copyright holder nor the names of its
//    contributors may be used to endorse or promote products derived from this
//    software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
// ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
// LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
// CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
// SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
// INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
// CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
// ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
// POSSIBILITY OF SUCH DAMAGE.
#include <bit>
#include <cmath>
#include <cstdint>
#include <limits>

#include "xrio/common/windows_log2_away_from_one.h"
#include "xrio/common/windows_math.h"

// log2 as Chrome on Windows x64 computes it. No open library gives its
// results, so it is in two files.
//
// This file is ported from AMD's FMA3 log2 (aocl-libm-ose,
// src/isa/avx2/masm/log2_fma3.asm): the special values, how the exponent is
// read and a subnormal normalized, the near-one series with its coefficients,
// and log2(e) split in two parts. Windows departs from that code here in
// three places, each found from its own results on more than 22 million
// inputs and said below: the range on which it takes the near-one series, the
// order in which it sums the series, and how it turns the natural logarithm
// away from one into log2.
//
// windows_log2_away_from_one.cc, written for Xrio from those results, computes
// that natural logarithm. With both files this function gives Windows'
// result, bit for bit, on every one of those inputs.

// Each operation rounds on its own: nothing is fused but where std::fma says
// so. Chromium builds with -ffp-contract=off, and this keeps it so under any
// setting that honors the pragma.
#pragma clang fp contract(off)

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

constexpr uint64_t kExponentMask = 0x7ff0000000000000;
constexpr uint64_t kMantissaMask = 0x000fffffffffffff;
constexpr uint64_t kQuietBit = 0x0008000000000000;
constexpr uint64_t kNegativeQuietNaN = 0xfff8000000000000;
constexpr uint64_t kOne = 0x3ff0000000000000;

// The range on which Windows takes the near-one series, read from the high 32
// bits of x, where the original takes it for |x - 1| < 1/16. It is about
// |ln x| < 1/16, but wider than (e^(-1/16), e^(1/16)) at each end: Windows'
// results switch from the table path to the series between 0x3fee0fa9fbc70273
// and 0x3fee0faafbc70100, and back between 0x3ff1082bd77d3517 and
// 0x3ff1082c577d34f6. A test of the high word alone, from the word below
// e^(-1/16)'s to e^(1/16)'s, is the one that falls in both.
constexpr uint32_t kNearOneLowWord = 0x3fee0faa;
constexpr uint32_t kNearOneHighWord = 0x3ff1082b;

// log2(e) split into a leading part with its low 32 bits clear and the rest.
constexpr uint64_t kLog2eLead = 0x3ff7154400000000;
constexpr uint64_t kLog2eTail = 0x3ecb295c17f0bbbe;

// Near one, log(x) is 2 atanh(r / (2 + r)) with r = x - 1, and r is split so
// that its leading bits are multiplied by log2(e) exactly. One statement per
// operation, so that no compiler fuses or reorders a rounding.
double NearOne(double x) {
  const double r = x - 1.0;
  const double two_plus_r = 2.0 + r;
  double u = r / two_plus_r;
  const double correction = r * u;
  u = u + u;
  const double v = u * u;
  const double u3 = v * u;
  // The original evaluates u^3 (c1 + c2 v) + u^7 (c3 + c4 v) with fused
  // steps. Windows sums the same coefficients by Horner's rule without
  // fusing, and subtracts the correction apart: only this order gives its
  // results on all of the 4,566,123 inputs it takes the series for.
  double poly = Double(0x3f3c8034c85dfff0) * v;
  poly = poly + Double(0x3f62492307f1519f);
  poly = poly * v;
  poly = poly + Double(0x3f89999999bac6d4);
  poly = poly * v;
  poly = poly + Double(0x3fb55555555554e6);
  double series = u3 * poly;
  series = series - correction;
  const double r_lead = Double(std::bit_cast<uint64_t>(r) & 0xffffffff00000000);
  const double r_trail = r - r_lead;
  series = series + r_trail;
  const double high = series * Double(kLog2eLead);
  series = series * Double(kLog2eTail);
  double result = r_lead * Double(kLog2eTail);
  const double lead = r_lead * Double(kLog2eLead);
  result = result + series;
  result = result + high;
  result = result + lead;
  return result;
}

}  // namespace

double WindowsLog2(double x) {
  const uint64_t bits = std::bit_cast<uint64_t>(x);
  // The exponent comes from the low 32 bits of the shifted word.
  double exponent = static_cast<double>(
      static_cast<int32_t>(static_cast<uint32_t>((bits >> 52) - 1023)));

  if ((bits & kExponentMask) == kExponentMask) {
    if (bits == 0x7ff0000000000000) {
      return x;
    }
    if (bits == 0xfff0000000000000) {
      return Double(kNegativeQuietNaN);
    }
    // A NaN comes back quiet, with its sign and payload.
    return Double(bits | kQuietBit);
  }
  if (x == 0.0) {
    return -std::numeric_limits<double>::infinity();
  }
  if (x < 0.0) {
    return Double(kNegativeQuietNaN);
  }

  const uint32_t high_word = static_cast<uint32_t>(bits >> 32);
  if (high_word >= kNearOneLowWord && high_word <= kNearOneHighWord) {
    return NearOne(x);
  }

  uint64_t mantissa = bits & kMantissaMask;
  if (exponent == -1023.0) {
    // A subnormal is normalized by subtracting 1 from 1.mantissa.
    const double normalized = Double(mantissa | kOne) - 1.0;
    const uint64_t normalized_bits = std::bit_cast<uint64_t>(normalized);
    mantissa = normalized_bits & kMantissaMask;
    exponent = static_cast<double>(
        static_cast<int32_t>(static_cast<uint32_t>(normalized_bits >> 52) -
                             2045));
  }

  // Away from one the original reads log2 from 256 rows and adds a series in
  // r = (F - Y) / F. Windows takes ln(2Y) instead, Y the mantissa in
  // [1/2, 1), from windows_log2_away_from_one.cc, and turns it into log2 with
  // log2(e) in two parts, summed in this order, which alone of the orders
  // tried gives its results.
  const windows_log2::LnParts ln = windows_log2::LnAwayFromOne(mantissa);
  const double leading = exponent + ln.lead * Double(kLog2eLead);
  double rest =
      std::fma(ln.rest, Double(kLog2eTail), ln.lead * Double(kLog2eTail));
  rest = rest + ln.rest * Double(kLog2eLead);
  return leading + rest;
}

}  // namespace xrio
